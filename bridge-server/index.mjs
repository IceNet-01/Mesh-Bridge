#!/usr/bin/env node

/**
 * Meshtastic Bridge Server
 *
 * This Node.js server bridges Meshtastic radios (via official @meshtastic libraries)
 * to the PWA frontend (via WebSocket).
 *
 * Architecture:
 * - Uses @meshtastic/transport-node-serial for serial communication
 * - Uses @meshtastic/core for protocol handling
 * - Handles all Meshtastic protocol details (protobuf, framing, etc.)
 * - Exposes simple WebSocket API for PWA to consume
 * - Serves static frontend files from dist/ directory in production
 */

import crypto from 'crypto';
import { TransportNodeSerial } from '@meshtastic/transport-node-serial';
import { MeshDevice } from '@meshtastic/core';
import { WebSocketServer } from 'ws';
import { SerialPort } from 'serialport';
import { createServer } from 'http';
import { readFileSync, writeFileSync, existsSync, realpathSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { networkInterfaces } from 'os';
import { MeshStore } from './store.mjs';
import { AlertWebhook } from './alerts.mjs';
import { WeatherAlertService } from './weatherAlerts.mjs';
import { Mailbox, resolveTarget, nodeIdOf } from './mailbox.mjs';
import { parseTcpAddress } from './protocols/tcpTransport.mjs';
import nodemailer from 'nodemailer';
import mqtt from 'mqtt';
import { Client, GatewayIntentBits } from 'discord.js';
import { createProtocol, getSupportedProtocols } from './protocols/index.mjs';
import fetch from 'node-fetch';
import { HttpsProxyAgent } from 'https-proxy-agent';
import noble from '@abandonware/noble';

// Make crypto available globally for @meshtastic libraries (if not already available)
// Node.js v20+ already has crypto on globalThis, so only set if undefined
if (!globalThis.crypto) {
  globalThis.crypto = crypto;
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const distPath = join(__dirname, '..', 'dist');

/** Resolve a serial device path (e.g. a /dev/serial/by-id/... link) to its real device. */
function resolveSerialPath(p) {
  try { return realpathSync(p); } catch { return p; }
}

/** "tcp://host:port" (normalised) for a networked radio address, or null */
function tcpRadioAddress(entry) {
  try {
    const { host, port } = parseTcpAddress(entry);
    return `tcp://${host}:${port}`;
  } catch {
    return null;
  }
}

/** BRIDGE_SERIAL_PORTS="/dev/serial/by-id/...,..." as a list (empty = no allowlist). */
function getSerialAllowlist() {
  return (process.env.BRIDGE_SERIAL_PORTS || '').split(',').map(s => s.trim()).filter(Boolean);
}
const configPath = join(__dirname, 'bridge-config.json');

class MeshtasticBridgeServer {
  constructor(port = 8080, host = '0.0.0.0') {
    this.wsPort = port;
    this.wsHost = host; // Bind address: '0.0.0.0' for LAN access, 'localhost' for local only
    this.wss = null;
    this.radios = new Map(); // radioId -> { device, transport, port, info }
    this.clients = new Set(); // WebSocket clients
    this.maxHistorySize = 1000;              // Keep last 1000 messages (increased for high uptime)

    // Node database + message history kept by the server and saved to disk, so every
    // dashboard (a phone included) opens with the full picture. See store.mjs.
    this.store = new MeshStore({
      dataDir: process.env.BRIDGE_DATA_DIR || join(__dirname, 'data'),
      maxMessages: this.maxHistorySize,
    });
    this.store.load();

    // Automatic NWS weather alerts (bridge-config.json "weatherAlerts"; see weatherAlerts.mjs).
    // Created before loadConfig() so the saved settings apply; polling starts once enabled.
    this.weatherAlerts = new WeatherAlertService({
      dataDir: this.store.dataDir,
      send: (text, channel, radioId) => this.sendWeatherBroadcast(text, channel, radioId),
      onChange: (state) => this.broadcast({ type: 'weather-auto-state', state }),
    });

    // Store-and-forward mailbox (bridge-config.json "mailbox"; see mailbox.mjs)
    this.mailbox = new Mailbox({
      dataDir: this.store.dataDir,
      deliver: (item, text) => this.sendDirectMessage(item.to, text),
      notify: (toNum, text) => this.sendDirectMessage(toNum, text),
      onChange: (state) => this.broadcast({ type: 'mailbox-state', state }),
    });
    this.messageHistory = this.store.messages; // same array: pushes below are saved
    this.seenMessageIds = new Set();         // Track message IDs for deduplication
    this.maxSeenMessages = 2000;             // Limit size of seen messages set (increased)
    this.seenMessageTimestamps = new Map();  // Track when message IDs were added for age-based cleanup

    // ===== CHANNEL FORWARDING CONFIGURATION =====
    // Two modes for channel forwarding:
    //
    // MODE 1: Simple index-based forwarding (enableSmartMatching = false)
    //   - Fast and simple
    //   - channelMap = null: Forward channel 0→0, 1→1, etc (passthrough)
    //   - channelMap = {0: 3, 1: 1}: Forward channel 0→3, 1→1, etc (custom mapping)
    //
    // MODE 2: Smart PSK matching (enableSmartMatching = true)
    //   - Searches ALL channels on target radio for matching PSK
    //   - Handles radios with channels on different indices
    //   - Example: Radio A has "skynet" on ch0, Radio B has "skynet" on ch3
    //            → Automatically forwards ch0→ch3 maintaining encryption
    //   - REQUIRED for private channel forwarding with mixed configurations
    //
    this.enableSmartMatching = true;  // Recommended: true for correct cross-index forwarding
    this.channelMap = null;           // Only used when enableSmartMatching = false

    // ===== ADVANCED FORWARDING OPTIONS =====
    // Forward node announcements (NODEINFO_APP packets) across bridge
    // Useful for: Bridging separate meshes so nodes become aware of each other
    // Warning: May create confusion if both radios are on same mesh
    this.forwardNodeInfo = false;     // Enable/disable node announcement forwarding
    this.forwardNodeInfoRateLimit = new Map(); // Track last forward time per node (prevent spam)

    // Forward encrypted messages by channel INDEX instead of PSK matching
    // When true: "Channel 0 → Channel 0" regardless of encryption keys
    // When false: Only forward if PSKs match
    // Use case: Bridging two separate encrypted meshes with different keys
    this.forwardEncryptedByIndex = false;  // Enable index-based encrypted forwarding

    // ===== COMMAND SYSTEM CONFIGURATION =====
    // Interactive bridge commands triggered by prefix (default: #)
    // Users can send commands like "#weather Seattle" or "#ping"
    // Bridge responds instead of forwarding the message
    //
    this.commandsEnabled = true;         // Enable/disable command system
    this.commandPrefix = '#';            // Command prefix (e.g., # for #ping, ! for !ping)
    this.commandRateLimit = 10;          // Max commands per minute per user
    this.commandUsage = new Map();       // Track command usage for rate limiting
    this.bridgeStartTime = Date.now();   // Track uptime
    // Radio auto-connect runs only here, on the server (AUTO_CONNECT, BRIDGE_SERIAL_PORTS);
    // dashboards just show its state
    this.autoConnectEnabled = process.env.AUTO_CONNECT !== 'false';
    this.lastAutoScan = null;

    // Enabled commands list - remove any you don't want
    this.enabledCommands = [
      'ping', 'help', 'status', 'time', 'uptime', 'version',
      'weather', 'forecast', 'alerts', 'nws', 'radios', 'channels',
      'stats', 'nodes', 'ai', 'ask', 'email', 'discord', 'notify', 'msg'
    ];

    // ===== AI ASSISTANT CONFIGURATION =====
    // Optional AI assistant powered by local LLM (Ollama)
    // Responds to questions via #ai or #ask commands
    //
    this.aiEnabled = false;                    // Enable/disable AI assistant (requires Ollama)
    this.aiEndpoint = 'http://localhost:11434'; // Ollama API endpoint
    this.aiModel = 'llama3.2:1b';              // Default model (fast, ~700MB)
    this.aiMaxTokens = 50;                     // Limit response length
    this.aiMaxResponseLength = 200;            // Max chars (Meshtastic limit ~237)
    this.aiTimeout = 60000;                    // 60 s: a cold model load on a small CPU alone can take ~15 s
    this.aiKeepAlive = '24h';                 // Keep the model loaded in Ollama between questions (its default is 5 min)
    this.aiRateLimit = 3;                      // Max 3 AI queries per minute per user
    this.aiUsage = new Map();                  // Track AI usage separately
    this.aiSystemPrompt = 'You are a helpful assistant answering questions sent over a LoRa mesh radio network (Meshtastic, 915 MHz in the US). Keep ALL responses under 200 characters. Be extremely concise and direct. No explanations unless asked.';

    // ===== HTTP PROXY CONFIGURATION =====
    // Configure proxy agent for fetch requests (respects https_proxy env var)
    this.httpsAgent = process.env.https_proxy || process.env.HTTPS_PROXY
      ? new HttpsProxyAgent(process.env.https_proxy || process.env.HTTPS_PROXY)
      : undefined;

    // ===== EMAIL CONFIGURATION =====
    this.emailEnabled = false;                 // Enable/disable email notifications
    this.emailHost = '';                       // SMTP host (e.g., smtp.gmail.com)
    this.emailPort = 587;                      // SMTP port (587 for TLS, 465 for SSL)
    this.emailSecure = false;                  // Use SSL (true for port 465)
    this.emailUser = '';                       // SMTP username/email
    this.emailPassword = '';                   // SMTP password or app-specific password
    this.emailFrom = '';                       // From email address
    this.emailTo = '';                         // Default recipient email address
    this.emailSubjectPrefix = '[Meshtastic]';  // Email subject prefix

    // ===== DISCORD CONFIGURATION =====
    this.discordEnabled = false;               // Enable/disable Discord notifications
    this.discordWebhook = '';                  // Discord webhook URL (one-way: mesh → Discord)
    this.discordUsername = 'Meshtastic Bridge'; // Bot username for Discord messages
    this.discordAvatarUrl = '';                // Optional avatar URL for Discord bot

    // Discord Bot (two-way: mesh ↔ Discord)
    this.discordBotEnabled = false;            // Enable/disable Discord bot
    this.discordBotToken = '';                 // Discord bot token
    this.discordChannelId = '';                // Discord channel ID to monitor
    this.discordClient = null;                 // Discord.js client instance
    this.discordSendEmergency = false;         // Auto-send emergency/SOS messages to Discord

    // ===== MQTT CONFIGURATION =====
    this.mqttEnabled = false;                  // Enable/disable MQTT bridge
    this.mqttBrokerUrl = '';                   // MQTT broker URL (e.g., mqtt://broker.hivemq.com:1883)
    this.mqttUsername = '';                    // MQTT username (if required)
    this.mqttPassword = '';                    // MQTT password (if required)
    this.mqttTopicPrefix = 'meshtastic';       // Topic prefix (e.g., meshtastic/channel0)
    this.mqttClientId = `mesh-bridge-${Date.now()}`; // Unique client ID
    this.mqttQos = 0;                          // QoS level (0, 1, or 2)
    this.mqttRetain = false;                   // Retain messages
    this.mqttClient = null;                    // MQTT client instance

    // ===== ADVERTISEMENT BOT CONFIGURATION =====
    // Periodically send advertisement messages to inform users about the bot
    this.adBotEnabled = false;                 // Enable/disable advertisement bot
    this.adBotInterval = 3600000;              // Default: 1 hour (in milliseconds)
    this.adBotMessages = [];                   // Array of messages to rotate through
    this.adBotTargetRadios = [];               // Target radios (empty = all radios)
    this.adBotChannel = 0;                     // Channel to send on (0 = public)
    this.adBotLastSent = new Map();            // Track last send time per radio
    this.adBotTimer = null;                    // Interval timer reference
    this.adBotMessageIndex = 0;                // Current message index for rotation

    // ===== PORT EXCLUSION CONFIGURATION =====
    // Ports to exclude from bridge usage (persists across reboots)
    // Useful for: Reserving ports for other applications, preventing accidental connections
    this.excludedPorts = [];                   // Array of port paths to exclude (e.g., ['/dev/ttyUSB0'])

    // ===== NETWORKED RADIOS =====
    // Radios reached over TCP (Meshtastic stream API, port 4403): bridge-config.json "tcpRadios"
    // plus BRIDGE_TCP_RADIOS="host:port,...". Connected (and reconnected) by auto-connect.
    this.tcpRadios = [];

    // ===== ALERT WEBHOOK =====
    // POSTs DMs to the bridge and #sos calls to one URL (Home Assistant webhook, ntfy, ...).
    // Settings: bridge-config.json "alertWebhook"; see alerts.mjs.
    this.alerts = new AlertWebhook();

    // ===== PUBLIC CHANNEL CONFIGURATION =====
    // Disable all bridge features on the default public channel (PSK: AQ==)
    // When enabled: Only private/custom channels will be bridged
    // Use case: Keep bridge functionality private, avoid public mesh activity
    this.disablePublicChannel = false;         // Disable forwarding/commands on default public channel
    this.publicChannelPSK = 'AQ==';            // Default Meshtastic public channel PSK (base64 for 0x01)

    // ===== CONSOLE OUTPUT CAPTURE =====
    // Capture all console output and broadcast to WebSocket clients for raw log viewing
    this.consoleBuffer = [];                   // Buffer for raw console output
    this.maxConsoleBuffer = 5000;              // Keep last 5000 lines (increased for high uptime)
    this.setupConsoleCapture();

    // Periodic cleanup task for memory management (runs every 10 minutes)
    setInterval(() => this.performMemoryCleanup(), 10 * 60 * 1000);

    // Load persistent configuration (AI state, etc.)
    this.loadConfig();

    console.log(`\n⚙️  BRIDGE CONFIGURATION:`);
    console.log(`   Smart channel matching: ${this.enableSmartMatching ? 'ENABLED (recommended)' : 'DISABLED'}`);
    console.log(`   Manual channel map: ${this.channelMap ? JSON.stringify(this.channelMap) : 'None (auto-detect)'}`);
    console.log(`   Forward node announcements: ${this.forwardNodeInfo ? 'ENABLED' : 'DISABLED'}`);
    console.log(`   Forward encrypted by index: ${this.forwardEncryptedByIndex ? 'ENABLED' : 'DISABLED'}`);
    console.log(`   Command system: ${this.commandsEnabled ? 'ENABLED' : 'DISABLED'}`);
    if (this.commandsEnabled) {
      console.log(`   Command prefix: ${this.commandPrefix}`);
      console.log(`   Available commands: ${this.enabledCommands.length} commands`);
    }
    console.log(`   AI assistant: ${this.aiEnabled ? 'ENABLED' : 'DISABLED'}`);
    if (this.aiEnabled) {
      console.log(`   AI model: ${this.aiModel}`);
      console.log(`   AI endpoint: ${this.aiEndpoint}`);
    }
    console.log(`   Email notifications: ${this.emailEnabled ? 'ENABLED' : 'DISABLED'}`);
    if (this.emailEnabled) {
      console.log(`   Email recipient: ${this.emailTo}`);
    }
    console.log(`   Discord webhook: ${this.discordEnabled ? 'ENABLED' : 'DISABLED'}`);
    console.log(`   Discord bot: ${this.discordBotEnabled ? 'ENABLED' : 'DISABLED'}`);
    if (this.discordBotEnabled) {
      console.log(`   Discord bot status: ${this.discordClient ? 'CONNECTED' : 'NOT CONNECTED'}`);
      if (!this.discordClient) {
        if (!this.discordBotToken) {
          console.log(`   Discord bot issue: Missing bot token`);
        } else if (!this.discordChannelId) {
          console.log(`   Discord bot issue: Missing channel ID`);
        } else {
          console.log(`   Discord bot issue: Connection failed (check token/permissions)`);
        }
      }
    }
    console.log(`   MQTT bridge: ${this.mqttEnabled ? 'ENABLED' : 'DISABLED'}`);
    if (this.mqttEnabled) {
      console.log(`   MQTT broker: ${this.mqttBrokerUrl}`);
      console.log(`   MQTT topic prefix: ${this.mqttTopicPrefix}`);
    }
    console.log(`   Public channel (AQ==): ${this.disablePublicChannel ? 'DISABLED (private only)' : 'ENABLED'}`);
    console.log('');
  }

  /**
   * Setup console output capture to broadcast to WebSocket clients
   */
  setupConsoleCapture() {
    // Store original console methods
    const originalLog = console.log;
    const originalError = console.error;
    const originalWarn = console.warn;
    const originalInfo = console.info;

    // Helper to capture and broadcast console output
    const captureOutput = (level, args) => {
      // Convert arguments to string
      const message = args.map(arg =>
        typeof arg === 'object' ? JSON.stringify(arg, null, 2) : String(arg)
      ).join(' ');

      // Add to buffer with timestamp
      const line = {
        timestamp: new Date().toISOString(),
        level,
        message
      };

      this.consoleBuffer.push(line);

      // Trim buffer if too large
      if (this.consoleBuffer.length > this.maxConsoleBuffer) {
        this.consoleBuffer = this.consoleBuffer.slice(-this.maxConsoleBuffer);
      }

      // Broadcast to all connected WebSocket clients
      this.broadcast({
        type: 'console-output',
        line
      });
    };

    // Override console methods
    console.log = (...args) => {
      originalLog(...args);
      captureOutput('log', args);
    };

    console.error = (...args) => {
      originalError(...args);
      captureOutput('error', args);
    };

    console.warn = (...args) => {
      originalWarn(...args);
      captureOutput('warn', args);
    };

    console.info = (...args) => {
      originalInfo(...args);
      captureOutput('info', args);
    };

    // Store originals for potential restoration
    this.originalConsole = {
      log: originalLog,
      error: originalError,
      warn: originalWarn,
      info: originalInfo
    };
  }

  /**
   * Load persistent configuration from file
   */
  loadConfig() {
    try {
      if (existsSync(configPath)) {
        const configData = readFileSync(configPath, 'utf8');
        const config = JSON.parse(configData);

        // Load AI enabled state
        if (config.aiEnabled !== undefined) {
          this.aiEnabled = config.aiEnabled;
          console.log(`📋 Loaded AI state from config: ${this.aiEnabled ? 'ENABLED' : 'DISABLED'}`);
        }
        // Load AI model/endpoint/keep-alive/timeout (so a model picked in the UI survives a restart)
        if (typeof config.aiModel === 'string' && config.aiModel) this.aiModel = config.aiModel;
        if (typeof config.aiEndpoint === 'string' && config.aiEndpoint) this.aiEndpoint = config.aiEndpoint.replace(/\/+$/, '');
        if (config.aiKeepAlive !== undefined && config.aiKeepAlive !== null) this.aiKeepAlive = config.aiKeepAlive;
        if (Number.isFinite(config.aiTimeout) && config.aiTimeout >= 5000) this.aiTimeout = config.aiTimeout;

        // Load Email configuration
        if (config.email) {
          if (config.email.enabled !== undefined) this.emailEnabled = config.email.enabled;
          if (config.email.host) this.emailHost = config.email.host;
          if (config.email.port !== undefined) this.emailPort = config.email.port;
          if (config.email.secure !== undefined) this.emailSecure = config.email.secure;
          if (config.email.user) this.emailUser = config.email.user;
          if (config.email.password) this.emailPassword = config.email.password;
          if (config.email.from) this.emailFrom = config.email.from;
          if (config.email.to) this.emailTo = config.email.to;
          if (config.email.subjectPrefix) this.emailSubjectPrefix = config.email.subjectPrefix;
          console.log(`📋 Loaded Email config: ${this.emailEnabled ? 'ENABLED' : 'DISABLED'}`);
        }

        // Load Discord configuration
        if (config.discord) {
          if (config.discord.enabled !== undefined) this.discordEnabled = config.discord.enabled;
          if (config.discord.webhook) this.discordWebhook = config.discord.webhook;
          if (config.discord.username) this.discordUsername = config.discord.username;
          if (config.discord.avatarUrl) this.discordAvatarUrl = config.discord.avatarUrl;

          // Load Discord bot configuration
          if (config.discord.botEnabled !== undefined) this.discordBotEnabled = config.discord.botEnabled;
          if (config.discord.botToken) this.discordBotToken = config.discord.botToken;
          if (config.discord.channelId) this.discordChannelId = config.discord.channelId;
          if (config.discord.sendEmergency !== undefined) this.discordSendEmergency = config.discord.sendEmergency;

          console.log(`📋 Loaded Discord config: Webhook=${this.discordEnabled ? 'ENABLED' : 'DISABLED'}, Bot=${this.discordBotEnabled ? 'ENABLED' : 'DISABLED'}, Emergency=${this.discordSendEmergency ? 'ENABLED' : 'DISABLED'}`);
        }

        // Load MQTT configuration
        if (config.mqtt) {
          if (config.mqtt.enabled !== undefined) this.mqttEnabled = config.mqtt.enabled;
          if (config.mqtt.brokerUrl) this.mqttBrokerUrl = config.mqtt.brokerUrl;
          if (config.mqtt.username) this.mqttUsername = config.mqtt.username;
          if (config.mqtt.password) this.mqttPassword = config.mqtt.password;
          if (config.mqtt.topicPrefix) this.mqttTopicPrefix = config.mqtt.topicPrefix;
          if (config.mqtt.qos !== undefined) this.mqttQos = config.mqtt.qos;
          if (config.mqtt.retain !== undefined) this.mqttRetain = config.mqtt.retain;
          console.log(`📋 Loaded MQTT config: ${this.mqttEnabled ? 'ENABLED' : 'DISABLED'}`);
        }

        // Load Advertisement Bot configuration
        if (config.advertisementBot) {
          if (config.advertisementBot.enabled !== undefined) this.adBotEnabled = config.advertisementBot.enabled;
          if (config.advertisementBot.interval !== undefined) this.adBotInterval = config.advertisementBot.interval;
          if (Array.isArray(config.advertisementBot.messages)) this.adBotMessages = config.advertisementBot.messages;
          if (Array.isArray(config.advertisementBot.targetRadios)) this.adBotTargetRadios = config.advertisementBot.targetRadios;
          if (config.advertisementBot.channel !== undefined) this.adBotChannel = config.advertisementBot.channel;
          console.log(`📋 Loaded Advertisement Bot config: ${this.adBotEnabled ? 'ENABLED' : 'DISABLED'}`);
        }

        // Load Port Exclusion configuration
        // Load networked (TCP) radios
        if (Array.isArray(config.tcpRadios)) {
          this.tcpRadios = config.tcpRadios.map(tcpRadioAddress).filter(Boolean);
          if (this.tcpRadios.length) console.log(`📋 Loaded ${this.tcpRadios.length} TCP radio(s): ${this.tcpRadios.join(', ')}`);
        }

        // Load store-and-forward settings
        if (config.mailbox) {
          try {
            this.mailbox.update(config.mailbox);
          } catch (error) {
            console.error(`⚠️  Ignoring invalid mailbox settings: ${error.message}`);
          }
        }

        // Load automatic weather alert settings
        if (config.weatherAlerts) {
          try {
            this.weatherAlerts.update(config.weatherAlerts);
            const wa = this.weatherAlerts.config;
            console.log(`📋 Loaded weather alerts: ${wa.enabled ? 'ENABLED' : 'DISABLED'} (${wa.zones.length ? wa.zones.length + ' zone(s)' : wa.point ? 'point' : 'no area'})`);
          } catch (error) {
            console.error(`⚠️  Ignoring invalid weatherAlerts settings: ${error.message}`);
          }
        }

        // Load alert webhook settings
        if (config.alertWebhook) {
          try {
            this.alerts.update(config.alertWebhook);
            console.log(`📋 Loaded alert webhook: ${this.alerts.config.enabled ? 'ENABLED' : 'DISABLED'}`);
          } catch (error) {
            console.error(`⚠️  Ignoring invalid alertWebhook settings: ${error.message}`);
          }
        }

        if (Array.isArray(config.excludedPorts)) {
          this.excludedPorts = config.excludedPorts;
          console.log(`📋 Loaded ${this.excludedPorts.length} excluded port(s)`);
          if (this.excludedPorts.length > 0) {
            console.log(`   Excluded: ${this.excludedPorts.join(', ')}`);
          }
        }

        // Load Public Channel configuration
        if (config.disablePublicChannel !== undefined) {
          this.disablePublicChannel = config.disablePublicChannel;
          console.log(`📋 Loaded public channel config: ${this.disablePublicChannel ? 'DISABLED (private only)' : 'ENABLED'}`);
        }
      }
    } catch (error) {
      console.error('⚠️  Error loading config file:', error.message);
      // Continue with defaults if config file is corrupted or missing
    }
  }

  /**
   * Save persistent configuration to file
   */
  saveConfig() {
    try {
      const config = {
        aiEnabled: this.aiEnabled,
        aiModel: this.aiModel,
        aiEndpoint: this.aiEndpoint,
        aiKeepAlive: this.aiKeepAlive,
        aiTimeout: this.aiTimeout,
        email: {
          enabled: this.emailEnabled,
          host: this.emailHost,
          port: this.emailPort,
          secure: this.emailSecure,
          user: this.emailUser,
          password: this.emailPassword, // Stored securely in config file
          from: this.emailFrom,
          to: this.emailTo,
          subjectPrefix: this.emailSubjectPrefix
        },
        discord: {
          enabled: this.discordEnabled,
          webhook: this.discordWebhook,
          username: this.discordUsername,
          avatarUrl: this.discordAvatarUrl,
          botEnabled: this.discordBotEnabled,
          botToken: this.discordBotToken,
          channelId: this.discordChannelId,
          sendEmergency: this.discordSendEmergency
        },
        mqtt: {
          enabled: this.mqttEnabled,
          brokerUrl: this.mqttBrokerUrl,
          username: this.mqttUsername,
          password: this.mqttPassword, // Stored securely in config file
          topicPrefix: this.mqttTopicPrefix,
          qos: this.mqttQos,
          retain: this.mqttRetain
        },
        advertisementBot: {
          enabled: this.adBotEnabled,
          interval: this.adBotInterval,
          messages: this.adBotMessages,
          targetRadios: this.adBotTargetRadios,
          channel: this.adBotChannel
        },
        excludedPorts: this.excludedPorts,
        disablePublicChannel: this.disablePublicChannel,
        alertWebhook: this.alerts.config,
        weatherAlerts: this.weatherAlerts.config,
        mailbox: this.mailbox.config,
        tcpRadios: this.tcpRadios
      };

      writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
      console.log(`💾 Configuration saved to ${configPath}`);
    } catch (error) {
      console.error('❌ Error saving config file:', error.message);
    }
  }

  /**
   * Handle API requests
   */
  async handleApiRequest(req, res) {
    const url = new URL(req.url, `http://${req.headers.host}`);

    // Version check endpoint
    if (url.pathname === '/api/version-check' && req.method === 'GET') {
      try {
        const versionInfo = await this.checkForUpdates();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(versionInfo));
        return true;
      } catch (error) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: error.message }));
        return true;
      }
    }

    // Update endpoint
    if (url.pathname === '/api/update' && req.method === 'POST') {
      try {
        let body = '';
        req.on('data', chunk => {
          body += chunk.toString();
        });

        req.on('end', async () => {
          const { password } = JSON.parse(body || '{}');

          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Transfer-Encoding': 'chunked'
          });

          await this.performUpdate(res, password);
        });

        return true;
      } catch (error) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: error.message }));
        return true;
      }
    }

    // Ollama status endpoint
    if (url.pathname === '/api/ollama/status' && req.method === 'GET') {
      try {
        const status = await this.checkOllamaStatus();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(status));
        return true;
      } catch (error) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: error.message }));
        return true;
      }
    }

    // Ollama install endpoint
    if (url.pathname === '/api/ollama/install' && req.method === 'POST') {
      try {
        let body = '';
        req.on('data', chunk => {
          body += chunk.toString();
        });

        req.on('end', async () => {
          const { password } = JSON.parse(body || '{}');

          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Transfer-Encoding': 'chunked'
          });

          await this.installOllama(res, password);
        });

        return true;
      } catch (error) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: error.message }));
        return true;
      }
    }

    // Ollama list models endpoint
    if (url.pathname === '/api/ollama/models' && req.method === 'GET') {
      try {
        const models = await this.listOllamaModels();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(models));
        return true;
      } catch (error) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: error.message }));
        return true;
      }
    }

    // Ollama pull model endpoint
    if (url.pathname === '/api/ollama/pull-model' && req.method === 'POST') {
      try {
        let body = '';
        req.on('data', chunk => {
          body += chunk.toString();
        });

        req.on('end', async () => {
          const { model } = JSON.parse(body || '{}');

          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Transfer-Encoding': 'chunked'
          });

          await this.pullOllamaModel(res, model);
        });

        return true;
      } catch (error) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: error.message }));
        return true;
      }
    }

    return false;
  }

  /**
   * Check for updates from GitHub
   */
  async checkForUpdates() {
    const { spawn } = await import('child_process');
    const projectRoot = join(__dirname, '..');

    try {
      // Helper function to run git commands
      const runGitCommand = (args) => {
        return new Promise((resolve, reject) => {
          const git = spawn('git', args, { cwd: projectRoot });
          let stdout = '';
          let stderr = '';

          git.stdout.on('data', (data) => { stdout += data.toString(); });
          git.stderr.on('data', (data) => { stderr += data.toString(); });

          git.on('close', (code) => {
            if (code !== 0) {
              reject(new Error(stderr || 'Git command failed'));
            } else {
              resolve(stdout.trim());
            }
          });
        });
      };

      // Get current branch name
      const currentBranch = await runGitCommand(['branch', '--show-current']);

      // Get current commit hash
      const currentCommit = await runGitCommand(['rev-parse', 'HEAD']);
      const currentCommitShort = currentCommit.substring(0, 7);

      // Get current commit message
      const currentCommitMsg = await runGitCommand(['log', '-1', '--pretty=%s']);

      // Get current commit date
      const currentCommitDate = await runGitCommand(['log', '-1', '--pretty=%ci']);

      // Fetch latest from origin (don't error if it fails - might be offline)
      try {
        await runGitCommand(['fetch', 'origin', 'main']);
      } catch (fetchError) {
        console.warn('⚠️ Could not fetch from origin:', fetchError.message);
      }

      // Get main branch commit hash
      const mainCommit = await runGitCommand(['rev-parse', 'origin/main']);
      const mainCommitShort = mainCommit.substring(0, 7);

      // Get main branch commit message
      const mainCommitMsg = await runGitCommand(['log', 'origin/main', '-1', '--pretty=%s']);

      // Get main branch commit date
      const mainCommitDate = await runGitCommand(['log', 'origin/main', '-1', '--pretty=%ci']);

      // Check if update is available (current commit != main commit)
      const updateAvailable = currentCommit !== mainCommit;

      // Get number of commits behind
      let commitsBehind = 0;
      if (updateAvailable) {
        try {
          const revList = await runGitCommand(['rev-list', '--count', `HEAD..origin/main`]);
          commitsBehind = parseInt(revList) || 0;
        } catch (e) {
          // If this fails, local might be ahead or diverged
          commitsBehind = 0;
        }
      }

      return {
        current: `${currentBranch}@${currentCommitShort}`,
        currentCommit: currentCommit,
        currentBranch: currentBranch,
        currentCommitMsg: currentCommitMsg,
        currentCommitDate: currentCommitDate,
        latest: `main@${mainCommitShort}`,
        latestCommit: mainCommit,
        latestCommitMsg: mainCommitMsg,
        latestCommitDate: mainCommitDate,
        updateAvailable,
        commitsBehind,
        releaseUrl: 'https://github.com/IceNet-01/Mesh-Bridge',
        publishedAt: mainCommitDate,
        releaseNotes: updateAvailable
          ? `${commitsBehind} commit(s) behind main branch.\n\nLatest on main:\n${mainCommitMsg}`
          : 'Your local repository is up to date with main branch.'
      };
    } catch (error) {
      console.error('❌ Error checking for updates:', error);
      throw new Error(`Failed to check for updates: ${error.message}`);
    }
  }

  /**
   * Compare two semantic versions
   * Returns: 1 if a > b, -1 if a < b, 0 if equal
   */
  compareVersions(a, b) {
    const partsA = a.split('.').map(n => parseInt(n) || 0);
    const partsB = b.split('.').map(n => parseInt(n) || 0);

    for (let i = 0; i < Math.max(partsA.length, partsB.length); i++) {
      const numA = partsA[i] || 0;
      const numB = partsB[i] || 0;

      if (numA > numB) return 1;
      if (numA < numB) return -1;
    }

    return 0;
  }

  /**
   * Perform system update
   */
  async performUpdate(res, sudoPassword) {
    const { spawn } = await import('child_process');

    const sendProgress = (message) => {
      res.write(JSON.stringify({ type: 'progress', message }) + '\n');
    };

    const sendError = (message) => {
      res.write(JSON.stringify({ type: 'error', message }) + '\n');
      res.end();
    };

    const sendSuccess = (message) => {
      res.write(JSON.stringify({ type: 'success', message }) + '\n');
      res.end();
    };

    try {
      sendProgress('Checking git status...');

      // Navigate to project root
      const projectRoot = join(__dirname, '..');

      // Step 1: Git pull
      sendProgress('Pulling latest changes from GitHub...');
      await new Promise((resolve, reject) => {
        const gitPull = spawn('git', ['pull', 'origin', 'main'], {
          cwd: projectRoot,
          env: process.env
        });

        let stdout = '';
        let stderr = '';

        gitPull.stdout.on('data', (data) => {
          stdout += data.toString();
          sendProgress(`Git: ${data.toString().trim()}`);
        });

        gitPull.stderr.on('data', (data) => {
          stderr += data.toString();
        });

        gitPull.on('close', (code) => {
          if (code !== 0) {
            reject(new Error(`Git pull failed: ${stderr}`));
          } else {
            resolve();
          }
        });
      });

      // Step 2: npm install
      sendProgress('Installing dependencies...');
      await new Promise((resolve, reject) => {
        const npmArgs = ['install'];
        const npmCmd = sudoPassword ? 'sudo' : 'npm';
        const finalArgs = sudoPassword ? ['-S', 'npm', 'install'] : npmArgs;

        const npmInstall = spawn(npmCmd, finalArgs, {
          cwd: projectRoot,
          env: process.env
        });

        // If using sudo, write password to stdin
        if (sudoPassword) {
          npmInstall.stdin.write(sudoPassword + '\n');
          npmInstall.stdin.end();
        }

        let stdout = '';
        let stderr = '';

        npmInstall.stdout.on('data', (data) => {
          stdout += data.toString();
          const message = data.toString().trim();
          if (message) {
            sendProgress(`npm: ${message}`);
          }
        });

        npmInstall.stderr.on('data', (data) => {
          stderr += data.toString();
        });

        npmInstall.on('close', (code) => {
          if (code !== 0) {
            reject(new Error(`npm install failed: ${stderr}`));
          } else {
            resolve();
          }
        });
      });

      // Step 3: npm run build
      sendProgress('Building application...');
      await new Promise((resolve, reject) => {
        const npmBuild = spawn('npm', ['run', 'build'], {
          cwd: projectRoot,
          env: process.env
        });

        let stdout = '';
        let stderr = '';

        npmBuild.stdout.on('data', (data) => {
          stdout += data.toString();
          const message = data.toString().trim();
          if (message && !message.includes('vite v')) {
            sendProgress(`Build: ${message}`);
          }
        });

        npmBuild.stderr.on('data', (data) => {
          stderr += data.toString();
        });

        npmBuild.on('close', (code) => {
          if (code !== 0) {
            reject(new Error(`Build failed: ${stderr}`));
          } else {
            resolve();
          }
        });
      });

      // Step 4: Success
      sendSuccess('✅ Update completed successfully! Restarting server...');

      // Restart the server (exit process, systemd or pm2 will restart it)
      setTimeout(() => {
        process.exit(0);
      }, 1000);

    } catch (error) {
      console.error('❌ Update failed:', error);
      sendError(error.message);
    }
  }

  /**
   * Check Ollama installation and running status
   */
  async checkOllamaStatus() {
    const { spawn } = await import('child_process');

    return new Promise((resolve) => {
      // Check if ollama command exists
      const which = spawn('which', ['ollama']);
      let whichOutput = '';

      which.stdout.on('data', (data) => {
        whichOutput += data.toString();
      });

      which.on('close', async (code) => {
        const installed = code === 0;

        if (!installed) {
          resolve({
            installed: false,
            running: false,
            version: null,
            models: []
          });
          return;
        }

        // Check if Ollama is running by trying to connect to API
        try {
          const response = await fetch('http://localhost:11434/api/tags');
          const data = await response.json();

          // Get version
          let version = null;
          try {
            const versionProc = spawn('ollama', ['--version']);
            let versionOutput = '';
            versionProc.stdout.on('data', (data) => {
              versionOutput += data.toString();
            });
            await new Promise((res) => versionProc.on('close', res));
            version = versionOutput.trim();
          } catch (e) {
            // Ignore version fetch errors
          }

          resolve({
            installed: true,
            running: true,
            version,
            models: data.models || []
          });
        } catch (error) {
          // Ollama installed but not running
          resolve({
            installed: true,
            running: false,
            version: null,
            models: []
          });
        }
      });
    });
  }

  /**
   * Install Ollama
   */
  async installOllama(res, sudoPassword) {
    const { spawn } = await import('child_process');

    const sendProgress = (message) => {
      res.write(JSON.stringify({ type: 'progress', message }) + '\n');
    };

    const sendError = (message) => {
      res.write(JSON.stringify({ type: 'error', message }) + '\n');
      res.end();
    };

    const sendSuccess = (message) => {
      res.write(JSON.stringify({ type: 'success', message }) + '\n');
      res.end();
    };

    try {
      sendProgress('Starting Ollama installation...');

      // Download and run the install script
      await new Promise((resolve, reject) => {
        const curlCmd = 'curl -fsSL https://ollama.com/install.sh | sh';
        const shellCmd = sudoPassword ? 'sudo' : 'sh';
        const shellArgs = sudoPassword ? ['-S', 'sh', '-c', curlCmd] : ['-c', curlCmd];

        sendProgress('Downloading Ollama installer...');

        const install = spawn(shellCmd, shellArgs, {
          shell: true,
          env: process.env
        });

        // If using sudo, write password to stdin
        if (sudoPassword) {
          install.stdin.write(sudoPassword + '\n');
          install.stdin.end();
        }

        let stdout = '';
        let stderr = '';

        install.stdout.on('data', (data) => {
          stdout += data.toString();
          const message = data.toString().trim();
          if (message) {
            sendProgress(message);
          }
        });

        install.stderr.on('data', (data) => {
          stderr += data.toString();
          const message = data.toString().trim();
          if (message && !message.includes('password')) {
            sendProgress(message);
          }
        });

        install.on('close', (code) => {
          if (code !== 0) {
            reject(new Error(`Installation failed: ${stderr}`));
          } else {
            resolve();
          }
        });
      });

      sendProgress('Ollama installed successfully!');
      sendProgress('Starting Ollama service...');

      // Try to start ollama serve in the background
      spawn('nohup', ['ollama', 'serve', '&'], {
        detached: true,
        stdio: 'ignore'
      }).unref();

      sendSuccess('Ollama installation complete! The service has been started.');

    } catch (error) {
      console.error('❌ Ollama installation failed:', error);
      sendError(error.message);
    }
  }

  /**
   * List installed Ollama models
   */
  async listOllamaModels() {
    try {
      const response = await fetch('http://localhost:11434/api/tags');
      if (!response.ok) {
        throw new Error('Ollama is not running');
      }
      const data = await response.json();
      return { models: data.models || [] };
    } catch (error) {
      throw new Error(`Failed to list models: ${error.message}`);
    }
  }

  /**
   * Pull an Ollama model
   */
  async pullOllamaModel(res, modelName) {
    const { spawn } = await import('child_process');

    const sendProgress = (message) => {
      res.write(JSON.stringify({ type: 'progress', message }) + '\n');
    };

    const sendError = (message) => {
      res.write(JSON.stringify({ type: 'error', message }) + '\n');
      res.end();
    };

    const sendSuccess = (message) => {
      res.write(JSON.stringify({ type: 'success', message }) + '\n');
      res.end();
    };

    try {
      sendProgress(`Pulling model: ${modelName}...`);
      sendProgress('This may take several minutes depending on model size...');

      await new Promise((resolve, reject) => {
        const pull = spawn('ollama', ['pull', modelName]);

        let stdout = '';
        let stderr = '';

        pull.stdout.on('data', (data) => {
          stdout += data.toString();
          const message = data.toString().trim();
          if (message) {
            sendProgress(message);
          }
        });

        pull.stderr.on('data', (data) => {
          stderr += data.toString();
          const message = data.toString().trim();
          if (message) {
            sendProgress(message);
          }
        });

        pull.on('close', (code) => {
          if (code !== 0) {
            reject(new Error(`Failed to pull model: ${stderr || 'Unknown error'}`));
          } else {
            resolve();
          }
        });
      });

      sendSuccess(`Model ${modelName} pulled successfully!`);

    } catch (error) {
      console.error('❌ Model pull failed:', error);
      sendError(error.message);
    }
  }

  /**
   * Check if a port is available
   */
  async isPortAvailable(port, host) {
    return new Promise((resolve) => {
      const testServer = createServer();

      testServer.once('error', (error) => {
        if (error.code === 'EADDRINUSE') {
          resolve(false);
        } else {
          resolve(false);
        }
      });

      testServer.once('listening', () => {
        testServer.close(() => {
          resolve(true);
        });
      });

      testServer.listen(port, host);
    });
  }

  /**
   * Find an available port starting from the preferred port
   * Uses less common ports to avoid conflicts with standard services
   */
  async findAvailablePort(preferredPort, host, maxAttempts = 10) {
    // Less commonly used ports to try (avoiding 8080, 8081, 3000, 5173, etc.)
    const lessCommonPorts = [8888, 9080, 7080, 8765, 9090, 7777, 8889, 9081];
    let port = preferredPort;
    const attemptedPorts = [];

    for (let i = 0; i < maxAttempts; i++) {
      attemptedPorts.push(port);
      console.log(`🔍 Checking port ${port}...`);

      const available = await this.isPortAvailable(port, host);

      if (available) {
        if (port !== preferredPort) {
          console.log(`⚠️  Port ${preferredPort} was in use, using port ${port} instead`);
        }
        return port;
      } else {
        console.log(`⚠️  Port ${port} is already in use`);

        // Try less common ports if we haven't exhausted them
        if (i < lessCommonPorts.length) {
          port = lessCommonPorts[i];
        } else {
          port++;
        }
      }
    }

    throw new Error(
      `Could not find an available port. Tried ports: ${attemptedPorts.join(', ')}. ` +
      `Please free up one of these ports or specify a different port using BRIDGE_PORT environment variable.`
    );
  }

  /**
   * Start the HTTP and WebSocket server
   */
  async start() {
    console.log('🚀 Meshtastic Bridge Server starting...');
    console.log('📦 Using latest @meshtastic packages from Meshtastic Web monorepo');

    // Create HTTP server for static files
    const httpServer = createServer(async (req, res) => {
      // Handle API routes
      if (req.url.startsWith('/api/')) {
        const apiHandled = await this.handleApiRequest(req, res);
        if (apiHandled) {
          return;
        }
      }

      // Serve static files from dist/
      const staticFileServed = this.serveStaticFile(req, res);
      if (!staticFileServed) {
        res.writeHead(404);
        res.end('Not found');
      }
    });

    // Create WebSocket server attached to HTTP server
    this.wss = new WebSocketServer({ server: httpServer });

    this.wss.on('connection', (ws) => {
      console.log('📱 PWA client connected');
      this.clients.add(ws);

      // Send recent message history to new client
      ws.send(JSON.stringify({
        type: 'history',
        messages: this.messageHistory
      }));

      // Send the node database, so a new browser doesn't start with an empty node list
      ws.send(JSON.stringify({
        type: 'nodes-snapshot',
        nodes: this.store.getNodes()
      }));

      // Send console output buffer to new client
      ws.send(JSON.stringify({
        type: 'console-history',
        lines: this.consoleBuffer
      }));

      // Send current radio status with complete state
      const radiosStatus = Array.from(this.radios.entries()).map(([id, radio]) => ({
        id,
        port: radio.port,
        status: radio.status || 'connecting',
        protocol: radio.protocolType || 'meshtastic',
        nodeInfo: radio.nodeInfo,
        channels: Array.from(radio.channels.entries()).map(([idx, ch]) => ({
          index: idx,
          name: ch.name,
          role: ch.role,
          psk: ch.psk
        })),
        batteryLevel: radio.telemetry?.batteryLevel,
        voltage: radio.telemetry?.voltage,
        channelUtilization: radio.telemetry?.channelUtilization,
        airUtilTx: radio.telemetry?.airUtilTx,
        messagesReceived: radio.messagesReceived || 0,
        messagesSent: radio.messagesSent || 0,
        errors: radio.errors || 0,
        info: radio.info
      }));

      if (radiosStatus.length > 0) {
        console.log(`📡 Sending ${radiosStatus.length} persisted radio(s) to new client`);
      }

      ws.send(JSON.stringify({
        type: 'radios',
        radios: radiosStatus
      }));

      // Send bridge server info (start time for accurate uptime calculation)
      ws.send(JSON.stringify({
        type: 'bridge-info',
        startTime: this.bridgeStartTime,
        autoConnect: this.autoConnectEnabled,
        lastAutoScan: this.lastAutoScan
      }));

      ws.on('message', async (data) => {
        try {
          const message = JSON.parse(data.toString());
          await this.handleClientMessage(ws, message);
        } catch (error) {
          console.error('❌ Error handling client message:', error);
          ws.send(JSON.stringify({
            type: 'error',
            error: error.message
          }));
        }
      });

      ws.on('close', () => {
        console.log('📱 PWA client disconnected');
        this.clients.delete(ws);
      });

      ws.on('error', (error) => {
        console.error('❌ WebSocket error:', error);
        this.clients.delete(ws);
      });
    });

    // Start HTTP server with automatic port conflict resolution
    try {
      const actualPort = await this.findAvailablePort(this.wsPort, this.wsHost);
      this.wsPort = actualPort; // Update to the actual port being used

      // Now start the server on the available port
      await new Promise((resolve, reject) => {
        httpServer.once('error', reject);
        httpServer.once('listening', resolve);
        httpServer.listen(this.wsPort, this.wsHost);
      });

      const isLanMode = this.wsHost === '0.0.0.0';

      console.log(`✅ HTTP server listening on http://${this.wsHost}:${this.wsPort}`);
      console.log(`✅ WebSocket server listening on ws://${this.wsHost}:${this.wsPort}`);

      if (existsSync(distPath)) {
        console.log(`📂 Serving static files from: ${distPath}`);

        if (isLanMode) {
          // Get local IP addresses for LAN access
          const networkInterfaces = this.getNetworkInterfaces();
          console.log(`🌐 Access locally: http://localhost:${this.wsPort}`);
          if (networkInterfaces.length > 0) {
            console.log(`🌐 Access on LAN:`);
            networkInterfaces.forEach(iface => {
              console.log(`   http://${iface.address}:${this.wsPort} (${iface.name})`);
            });
          }
        } else {
          console.log(`🌐 Open http://localhost:${this.wsPort} in your browser`);
        }
      } else {
        console.log(`⚠️  No dist/ folder found - run 'npm run build' first for production mode`);
        console.log(`💡 For development, run 'npm run dev' in a separate terminal`);
      }

      console.log('📻 Ready to connect radios...');
      console.log('');

      // Connect to MQTT if enabled
      if (this.mqttEnabled && this.mqttBrokerUrl) {
        this.connectMQTT();
      }

      // Connect to Discord bot if enabled
      if (this.discordBotEnabled && this.discordBotToken && this.discordChannelId) {
        this.connectDiscordBot();
      }

      // Auto-start AI assistant if it was previously enabled
      if (this.aiEnabled) {
        console.log('🤖 AI assistant was previously enabled, checking Ollama availability...');
        this.checkOllamaAndAutoStart();
      }

      // Start advertisement bot if enabled
      if (this.adBotEnabled) {
        console.log('📢 Advertisement bot enabled, starting...');
        this.setupAdvertisementBot();
      }

      // Auto-scan and auto-connect to radios for headless operation
      if (this.autoConnectEnabled) {
        console.log('🔍 Auto-connect enabled, scanning for radios...');
        setTimeout(() => this.autoScanAndConnect(), 2000); // Wait 2s for server to stabilize

        // Re-scan periodically for new radios
        setInterval(() => this.autoScanAndConnect(), 30000); // Every 30 seconds
      } else {
        console.log('ℹ️  Auto-connect disabled. Waiting for manual connection via web UI...');
      }
    } catch (error) {
      console.error('❌ Failed to start server:', error.message);
      throw error;
    }
  }

  /**
   * Serve static files from dist/ directory
   */
  serveStaticFile(req, res) {
    if (!existsSync(distPath)) {
      return false;
    }

    // Map URL to file path
    let filePath = req.url === '/' ? '/index.html' : req.url;

    // Remove query string
    const queryIndex = filePath.indexOf('?');
    if (queryIndex !== -1) {
      filePath = filePath.substring(0, queryIndex);
    }

    const fullPath = join(distPath, filePath);

    // Security: ensure file is within dist directory
    if (!fullPath.startsWith(distPath)) {
      return false;
    }

    if (!existsSync(fullPath)) {
      // For SPA routing, serve index.html for non-API routes
      if (!filePath.includes('.')) {
        const indexPath = join(distPath, 'index.html');
        if (existsSync(indexPath)) {
          const content = readFileSync(indexPath);
          res.writeHead(200, { 'Content-Type': 'text/html' });
          res.end(content);
          return true;
        }
      }
      return false;
    }

    try {
      const content = readFileSync(fullPath);
      const ext = filePath.split('.').pop();
      const contentType = {
        'html': 'text/html',
        'js': 'application/javascript',
        'css': 'text/css',
        'json': 'application/json',
        'png': 'image/png',
        'jpg': 'image/jpeg',
        'svg': 'image/svg+xml',
        'ico': 'image/x-icon',
        'woff': 'font/woff',
        'woff2': 'font/woff2'
      }[ext] || 'application/octet-stream';

      res.writeHead(200, { 'Content-Type': contentType });
      res.end(content);
      return true;
    } catch (error) {
      console.error(`❌ Error serving ${filePath}:`, error);
      return false;
    }
  }

  /**
   * Get network interfaces for LAN access information
   */
  getNetworkInterfaces() {
    const interfaces = [];
    const nets = networkInterfaces();

    for (const name of Object.keys(nets)) {
      for (const net of nets[name]) {
        // Skip internal (loopback) and non-IPv4 addresses
        if (net.family === 'IPv4' && !net.internal) {
          interfaces.push({
            name: name,
            address: net.address
          });
        }
      }
    }

    return interfaces;
  }

  /**
   * Handle messages from PWA clients
   */
  async handleClientMessage(ws, message) {
    try {
      switch (message.type) {
        case 'list-ports':
          await this.listPorts(ws);
          break;

        case 'scan-bluetooth':
          await this.scanBluetoothDevices(ws, message.scanDuration || 10000);
          break;

        case 'connect':
          await this.connectRadio(ws, message.port, message.protocol || 'meshtastic');
          break;

        case 'disconnect':
          await this.disconnectRadio(ws, message.radioId);
          break;

        case 'reboot-radio':
          await this.rebootRadio(ws, message.radioId);
          break;

        case 'sync-time':
          await this.syncRadioTime(ws, message.radioId);
          break;

        case 'get-channel':
          await this.getChannel(ws, message.radioId, message.channelIndex);
          break;

        case 'set-channel':
          await this.setChannel(ws, message.radioId, message.channelConfig);
          break;

        case 'get-config':
          await this.getRadioConfig(ws, message.radioId, message.configType);
          break;

        case 'set-config':
          await this.setRadioConfig(ws, message.radioId, message.configType, message.config);
          break;

        case 'set-owner':
          await this.setRadioOwner(ws, message.radioId, message.owner);
          break;

        case 'send-text':
          await this.sendText(ws, message.radioId, message.text, message.channel, message.destination);
          break;

        case 'ping':
          ws.send(JSON.stringify({ type: 'pong' }));
          break;

        // AI Management
        case 'ai-get-config':
          await this.aiGetConfig(ws);
          break;

        case 'ai-set-enabled':
          await this.aiSetEnabled(ws, message.enabled);
          break;

        case 'ai-list-models':
          await this.aiListModels(ws);
          break;

        case 'ai-set-model':
          await this.aiSetModel(ws, message.model);
          break;

        case 'ai-pull-model':
          await this.aiPullModel(ws, message.model);
          break;

        case 'ai-check-status':
          await this.aiCheckStatus(ws);
          break;

        // Communication Management
        case 'comm-get-config':
          await this.commGetConfig(ws);
          break;

        case 'comm-set-email':
          await this.commSetEmail(ws, message.config);
          break;

        case 'comm-set-discord':
          await this.commSetDiscord(ws, message.config);
          break;

        case 'comm-test-email':
          await this.commTestEmail(ws);
          break;

        case 'comm-test-discord':
          await this.commTestDiscord(ws);
          break;

        // MQTT Management
        case 'mqtt-get-config':
          await this.mqttGetConfig(ws);
          break;

        case 'mqtt-set-config':
          await this.mqttSetConfig(ws, message.config);
          break;

        case 'mqtt-test':
          await this.testMQTT(ws);
          break;

        case 'mqtt-enable':
          await this.mqttSetEnabled(ws, message.enabled);
          break;

        // Advertisement Bot Management
        case 'adbot-get-config':
          await this.adBotGetConfig(ws);
          break;

        case 'adbot-set-config':
          await this.adBotSetConfig(ws, message.config);
          break;

        case 'adbot-test':
          await this.adBotTest(ws);
          break;

        // Port Exclusion Management
        case 'port-exclude':
          await this.excludePort(ws, message.portPath);
          break;

        case 'port-include':
          await this.includePort(ws, message.portPath);
          break;

        case 'mailbox-get':
          ws.send(JSON.stringify({ type: 'mailbox-state', state: this.mailbox.state() }));
          break;

        case 'mailbox-add':
          try {
            const target = typeof message.to === 'number'
              ? { node: this.store.getNodes().find(n => n.num === message.to) || { num: message.to, longName: nodeIdOf(message.to) } }
              : resolveTarget(this.store.getNodes(), message.to);
            if (target.error) throw new Error(target.error);
            const ownRadio = Array.from(this.radios.values()).find(r => r.connected !== false && r.nodeNum);
            const item = this.mailbox.add({
              to: target.node.num,
              toName: target.node.longName || target.node.shortName,
              from: 'dashboard',
              fromName: ownRadio?.nodeInfo?.longName || 'Dashboard',
              text: this.truncateForMeshtastic(String(message.text || ''), 180),
              source: 'dashboard',
            });
            ws.send(JSON.stringify({ type: 'mailbox-added', success: true, id: item.id }));
            this.mailbox.onHeard(item.to); // delivers right away if the node was heard recently enough
          } catch (error) {
            ws.send(JSON.stringify({ type: 'mailbox-added', success: false, error: error.message }));
          }
          break;

        case 'mailbox-cancel':
          ws.send(JSON.stringify({ type: 'mailbox-cancelled', success: this.mailbox.cancel(message.id) }));
          break;

        case 'mailbox-set-config':
          try {
            this.mailbox.update(message.config || {});
            this.saveConfig();
            this.broadcast({ type: 'mailbox-state', state: this.mailbox.state() });
          } catch (error) {
            ws.send(JSON.stringify({ type: 'error', error: error.message }));
          }
          break;

        case 'weather-auto-get':
          ws.send(JSON.stringify({ type: 'weather-auto-state', state: this.weatherAlerts.publicState() }));
          break;

        case 'weather-auto-set-config':
          try {
            this.weatherAlerts.update(message.config || {});
            this.saveConfig();
            this.broadcast({ type: 'weather-auto-state', state: this.weatherAlerts.publicState() });
            ws.send(JSON.stringify({ type: 'weather-auto-saved', success: true }));
          } catch (error) {
            ws.send(JSON.stringify({ type: 'weather-auto-saved', success: false, error: error.message }));
          }
          break;

        case 'weather-auto-check':
          // Fetch now and report what WOULD be broadcast; sends nothing, remembers nothing
          try {
            const result = await this.weatherAlerts.poll({ dryRun: true });
            ws.send(JSON.stringify({ type: 'weather-auto-check-result', success: true, ...result }));
          } catch (error) {
            ws.send(JSON.stringify({ type: 'weather-auto-check-result', success: false, error: error.message }));
          }
          break;

        case 'alerts-get-config':
          ws.send(JSON.stringify({ type: 'alerts-config', config: this.alerts.publicConfig() }));
          break;

        case 'alerts-set-config':
          try {
            this.alerts.update(message.config || {});
            this.saveConfig();
            this.broadcast({ type: 'alerts-config', config: this.alerts.publicConfig() });
            ws.send(JSON.stringify({ type: 'alerts-saved', success: true }));
          } catch (error) {
            ws.send(JSON.stringify({ type: 'alerts-saved', success: false, error: error.message }));
          }
          break;

        case 'alerts-test': {
          const result = await this.alerts.send('test', { from: 'mesh-bridge' });
          ws.send(JSON.stringify({ type: 'alerts-test-result', ...result }));
          break;
        }

        case 'port-get-excluded':
          await this.getExcludedPorts(ws);
          break;

        // Public Channel Management
        case 'config-get-public-channel':
          await this.getPublicChannelConfig(ws);
          break;

        case 'config-set-public-channel':
          await this.setPublicChannelConfig(ws, message.disabled);
          break;

        default:
          ws.send(JSON.stringify({
            type: 'error',
            error: `Unknown message type: ${message.type}`
          }));
      }
    } catch (error) {
      console.error('❌ Error in handleClientMessage:', error);
      ws.send(JSON.stringify({
        type: 'error',
        error: error.message
      }));
    }
  }

  /**
   * List available serial ports
   */
  async listPorts(ws) {
    try {
      const ports = await SerialPort.list();

      // Filter for actual USB/ACM devices (not virtual ttyS* ports)
      const filteredPorts = ports.filter(port => {
        // Exclude virtual serial ports (ttyS*)
        if (port.path.match(/\/dev\/ttyS\d+$/)) {
          return false;
        }

        // Exclude user-configured excluded ports
        if (this.isPortExcluded(port.path)) {
          return false;
        }

        // With BRIDGE_SERIAL_PORTS set, list only those ports (the dashboard's auto-scan
        // connects whatever is listed here)
        if (!this.isPortAllowed(port.path)) {
          return false;
        }

        // Include USB and ACM devices
        return (
          port.path.includes('USB') ||
          port.path.includes('ACM') ||
          port.manufacturer?.toLowerCase().includes('silicon') ||
          port.manufacturer?.toLowerCase().includes('uart') ||
          port.manufacturer?.toLowerCase().includes('ch340') ||
          port.manufacturer?.toLowerCase().includes('cp210') ||
          port.manufacturer?.toLowerCase().includes('ftdi')
        );
      });

      const excludedCount = ports.length - filteredPorts.length;
      console.log(`📋 Found ${filteredPorts.length} USB/ACM serial ports (filtered ${excludedCount} virtual/excluded ports)`);

      ws.send(JSON.stringify({
        type: 'ports-list',
        ports: filteredPorts.map(p => ({
          path: p.path,
          manufacturer: p.manufacturer,
          serialNumber: p.serialNumber,
          vendorId: p.vendorId,
          productId: p.productId
        })),
        excludedPorts: this.excludedPorts
      }));
    } catch (error) {
      console.error('❌ Error listing ports:', error);
      ws.send(JSON.stringify({
        type: 'error',
        error: `Failed to list ports: ${error.message}`
      }));
    }
  }

  /**
   * Scan for Bluetooth devices
   */
  async scanBluetoothDevices(ws, scanDuration = 10000) {
    try {
      console.log(`🔵 Scanning for Bluetooth devices (${scanDuration/1000}s)...`);

      const devices = [];
      const MESHTASTIC_SERVICE_UUID = '6ba1b218-15a8-461f-9fa8-5dcae273eafd';

      // Check if Bluetooth is available before accessing noble.state
      // Accessing noble.state can throw ENODEV if no Bluetooth adapter exists
      let bluetoothState;
      try {
        bluetoothState = noble.state;
      } catch (stateError) {
        // No Bluetooth adapter available
        const errorMessage = stateError.code === 'ENODEV'
          ? 'No Bluetooth adapter found. Please ensure Bluetooth hardware is installed and enabled.'
          : `Bluetooth initialization failed: ${stateError.message}`;

        console.error(`❌ Bluetooth not available:`, errorMessage);
        ws.send(JSON.stringify({
          type: 'error',
          error: errorMessage
        }));
        return [];
      }

      return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
          noble.stopScanning();
          noble.removeAllListeners('discover');

          console.log(`🔵 Bluetooth scan complete. Found ${devices.length} Meshtastic device(s)`);

          ws.send(JSON.stringify({
            type: 'bluetooth-devices-list',
            devices: devices.map(d => ({
              address: d.address || d.id,
              id: d.id,
              name: d.name,
              rssi: d.rssi
            }))
          }));

          resolve(devices);
        }, scanDuration);

        const onDiscover = (peripheral) => {
          // Check if this is a Meshtastic device
          const serviceUuids = peripheral.advertisement.serviceUuids || [];
          const isMeshtastic = serviceUuids.some(uuid =>
            uuid.toLowerCase() === MESHTASTIC_SERVICE_UUID.toLowerCase().replace(/-/g, '')
          );

          if (isMeshtastic || (peripheral.advertisement.localName &&
                               peripheral.advertisement.localName.toLowerCase().includes('meshtastic'))) {
            const deviceId = peripheral.address || peripheral.id;

            // Check if we already found this device
            if (!devices.find(d => (d.address || d.id) === deviceId)) {
              devices.push({
                address: peripheral.address,
                id: peripheral.id,
                name: peripheral.advertisement.localName || 'Meshtastic Device',
                rssi: peripheral.rssi,
                peripheral: peripheral
              });

              console.log(`🔵 Found Meshtastic device: ${peripheral.advertisement.localName || 'Unknown'} (${deviceId}), RSSI: ${peripheral.rssi}`);

              // Send incremental update
              ws.send(JSON.stringify({
                type: 'bluetooth-device-found',
                device: {
                  address: peripheral.address || peripheral.id,
                  id: peripheral.id,
                  name: peripheral.advertisement.localName || 'Meshtastic Device',
                  rssi: peripheral.rssi
                }
              }));
            }
          }
        };

        noble.on('discover', onDiscover);

        // Check if Bluetooth is powered on
        const startScanning = () => {
          if (bluetoothState === 'poweredOn') {
            noble.startScanning([MESHTASTIC_SERVICE_UUID], false);
            console.log('🔵 Bluetooth scanning started...');
          } else {
            clearTimeout(timeout);
            noble.removeListener('discover', onDiscover);
            const error = new Error(`Bluetooth adapter not ready: ${bluetoothState}`);
            ws.send(JSON.stringify({
              type: 'error',
              error: error.message
            }));
            reject(error);
          }
        };

        if (bluetoothState === 'poweredOn') {
          startScanning();
        } else {
          // Wait for state change
          const stateChangeHandler = (state) => {
            bluetoothState = state;
            startScanning();
          };
          noble.once('stateChange', stateChangeHandler);

          // Timeout if Bluetooth doesn't become ready
          setTimeout(() => {
            if (bluetoothState !== 'poweredOn') {
              noble.removeListener('stateChange', stateChangeHandler);
              clearTimeout(timeout);
              noble.removeListener('discover', onDiscover);
              const error = new Error(`Bluetooth timeout: adapter is ${bluetoothState}, not poweredOn`);
              ws.send(JSON.stringify({
                type: 'error',
                error: error.message
              }));
              reject(error);
            }
          }, 5000); // 5 second timeout for Bluetooth to become ready
        }
      });
    } catch (error) {
      console.error('❌ Error scanning Bluetooth devices:', error);
      ws.send(JSON.stringify({
        type: 'error',
        error: `Failed to scan Bluetooth devices: ${error.message}`
      }));
      throw error;
    }
  }

  /**
   * Connect to a Meshtastic radio using modern @meshtastic libraries
   * @param {WebSocket} ws - Optional WebSocket client to notify (null for headless mode)
   * @param {string} portPath - Serial port path or Bluetooth device address
   * @param {string} protocol - Protocol type (default: 'meshtastic')
   */
  async connectRadio(ws, portPath, protocol = 'meshtastic') {
    try {
      console.log(`📻 Connecting to radio on ${portPath} using ${protocol} protocol...`);

      // Generate stable radio ID based on port path
      // This ensures reconnections on the same port reuse the same ID (prevents duplicates)
      const portHash = portPath.replace(/[^a-zA-Z0-9]/g, '-');
      const radioId = `radio-${portHash}`;

      // Networked radios: only the configured ones (tcpRadios / BRIDGE_TCP_RADIOS)
      const isTcp = /^tcp:\/\//i.test(portPath);
      if (isTcp && !this.getTcpRadios().includes(tcpRadioAddress(portPath))) {
        console.log(`🚫 Not connecting ${portPath}: not in tcpRadios / BRIDGE_TCP_RADIOS`);
        if (ws) ws.send(JSON.stringify({ type: 'error', error: `${portPath} is not a configured TCP radio` }));
        return;
      }

      // Serial ports outside BRIDGE_SERIAL_PORTS are never opened (Bluetooth is not affected)
      if (protocol !== 'bluetooth' && !isTcp && !this.isPortAllowed(portPath)) {
        console.log(`🚫 Not connecting ${portPath}: not in BRIDGE_SERIAL_PORTS`);
        if (ws) {
          ws.send(JSON.stringify({
            type: 'error',
            error: `Port ${portPath} is not in BRIDGE_SERIAL_PORTS on the bridge server`
          }));
        }
        return;
      }

      // Check if a radio already exists for this port (by resolved path, so a by-id link
      // and the ttyACM device it points to count as the same port)
      for (const [existingId, existingRadio] of this.radios.entries()) {
        if (existingRadio.port === portPath || resolveSerialPath(existingRadio.port) === resolveSerialPath(portPath)) {
          console.log(`ℹ️  Radio already connected to ${portPath} (${existingId})`);
          return; // Don't create duplicate
        }
      }

      // Create protocol handler
      const protocolHandler = createProtocol(protocol, radioId, portPath);

      // Subscribe to protocol events
      protocolHandler.on('message', (packet) => {
        this.handleMessagePacket(radioId, portPath, packet, protocolHandler.getProtocolName());
      });

      protocolHandler.on('nodeinfo-packet', (packet) => {
        this.handleNodeInfoPacket(radioId, packet);
      });

      protocolHandler.on('nodeInfo', async (nodeInfo) => {
        const radio = this.radios.get(radioId);
        if (radio) {
          // Check if this is the first time we're setting nodeInfo (initial configuration)
          const isInitialConfig = !radio.nodeInfo;

          radio.nodeInfo = nodeInfo;

          // Parse nodeId correctly - handle different formats
          try {
            if (nodeInfo.nodeId) {
              if (nodeInfo.nodeId.startsWith('!')) {
                // Format: "!e3d5b1aa" (hex with ! prefix)
                radio.nodeNum = parseInt(nodeInfo.nodeId.substring(1), 16);
              } else {
                // Try parsing as-is
                radio.nodeNum = parseInt(nodeInfo.nodeId, 16);
              }
            }
          } catch (error) {
            console.error(`❌ Failed to parse nodeId "${nodeInfo.nodeId}":`, error);
            radio.nodeNum = null;
          }

          // Only log on initial configuration, not on periodic updates
          if (isInitialConfig) {
            console.log(`✅ Radio ${radioId} configured: ${nodeInfo.longName} (${nodeInfo.nodeId}), nodeNum: ${radio.nodeNum}`);
          }

          // Broadcast updated radio info to clients (for UI refresh)
          this.broadcast({
            type: 'radio-updated',
            radio: this.getRadioInfo(radioId)
          });
        }
      });

      protocolHandler.on('channels', (channels) => {
        console.log(`🔐 Radio ${radioId} channels updated: ${channels.length} channels`);
        const radio = this.radios.get(radioId);
        if (radio) {
          // Convert array to Map for compatibility
          radio.channels = new Map();
          channels.forEach(ch => {
            radio.channels.set(ch.index, ch);
          });

          // Log channel configuration
          console.log(`\n📋 ========== Radio ${radioId} Channel Configuration ==========`);
          channels.forEach(ch => {
            const name = ch.settings?.name || ch.name || '(unnamed)';
            const psk = ch.settings?.psk || ch.psk || '';
            console.log(`   [${ch.index}] "${name}" PSK: ${psk ? psk.substring(0, 8) + '...' : '(none)'}`);
          });
          console.log(`============================================================\n`);

          // Broadcast updated radio info to clients
          this.broadcast({
            type: 'radio-updated',
            radio: this.getRadioInfo(radioId)
          });
        }
      });

      protocolHandler.on('config', (data) => {
        console.log(`⚙️  Radio ${radioId} config received: ${data.configType}`);
        const radio = this.radios.get(radioId);
        if (radio) {
          // Store config on radio object
          if (!radio.configs) {
            radio.configs = {};
          }
          radio.configs[data.configType] = data.config;

          // Broadcast config update to clients
          this.broadcast({
            type: 'radio-config-received',
            radioId: radioId,
            configType: data.configType,
            config: data.config
          });
        }
      });

      protocolHandler.on('telemetry', (telemetry) => {
        const radio = this.radios.get(radioId);
        if (radio) {
          radio.telemetry = telemetry;

          // Broadcast telemetry to clients
          this.broadcast({
            type: 'radio-telemetry',
            radioId: radioId,
            telemetry: telemetry
          });
        }
      });

      protocolHandler.on('node', (meshNode) => {
        // Check if this is a telemetry update (has battery/temp but no real name)
        const isTelemetry = (meshNode.batteryLevel !== undefined || meshNode.temperature !== undefined) &&
                           (meshNode.longName === 'Unknown' || meshNode.shortName === '????');

        if (isTelemetry) {
          const details = [];
          if (meshNode.batteryLevel !== undefined) details.push(`🔋${meshNode.batteryLevel}%`);
          if (meshNode.temperature !== undefined) details.push(`🌡️${meshNode.temperature}°C`);
          console.log(`📊 Telemetry update for ${meshNode.nodeId}: ${details.join(' ')}`);
        }
        // Nodes are logged when first discovered, don't spam on every update

        // Merge into the server's node database, then broadcast the merged node
        const { _timestamps, ...nodeFields } = meshNode;
        const storedNode = this.store.upsertNode(nodeFields, radioId);

        this.broadcast({
          type: 'node-info',
          radioId: radioId,
          node: storedNode || {
            ...nodeFields,
            lastHeard: meshNode.lastHeard?.toISOString?.() || new Date().toISOString(),
            fromRadio: radioId
          }
        });
      });

      protocolHandler.on('config', (configData) => {
        console.log(`⚙️  Radio ${radioId} config updated:`, configData.configType || 'unknown');

        // Handle new config format { configType, config } or legacy format (direct config object)
        if (configData.configType && configData.config) {
          // New format - send specific config response
          console.log(`📤 Broadcasting ${configData.configType} config to clients`);
          this.broadcast({
            type: 'radio-config-received',
            radioId: radioId,
            configType: configData.configType,
            config: configData.config
          });
        } else {
          // Legacy format - just config object (backward compatibility)
          console.log(`📤 Broadcasting legacy config update to clients`);
        }

        // Also broadcast updated radio info (includes protocolMetadata with loraConfig)
        this.broadcast({
          type: 'radio-updated',
          radio: this.getRadioInfo(radioId)
        });
      });

      protocolHandler.on('error', (error) => {
        console.error(`❌ Radio ${radioId} error:`, error);
        const radio = this.radios.get(radioId);
        if (radio) {
          radio.errors = (radio.errors || 0) + 1;
          // Broadcast updated radio stats
          this.broadcast({
            type: 'radio-updated',
            radio: this.getRadioInfo(radioId)
          });
        }
      });

      // Handle disconnection (when serial port closes naturally)
      protocolHandler.on('disconnected', () => {
        console.log(`🔌 Radio ${radioId} disconnected (${/^tcp:\/\//i.test(portPath) ? 'connection closed' : 'serial port closed'})`);
        this.handleRadioDisconnect(radioId);
      });

      // Store-and-forward: deliver held messages when their recipient is heard
      protocolHandler.on('heard', ({ from }) => {
        this.mailbox.onHeard(from);
      });

      // Neighbor Info (topology): which nodes a node hears directly
      protocolHandler.on('neighbor-info', ({ from, neighbors }) => {
        const node = this.store.setNeighbors(from, neighbors, radioId);
        if (node) {
          this.broadcast({ type: 'node-info', radioId, node });
        }
      });

      // Handle emergency/SOS waypoints
      protocolHandler.on('emergency', async (emergencyData) => {
        console.log(`🚨 Emergency detected from node ${emergencyData.from}`);

        // Alert webhook (phone notification)
        const wp = emergencyData.waypoint || {};
        this.sendAlert('sos', emergencyData.from, {
          text: [wp.name, wp.description].filter(Boolean).join(' - ') || 'SOS waypoint',
          latitude: wp.latitudeI ? wp.latitudeI / 1e7 : wp.latitude,
          longitude: wp.longitudeI ? wp.longitudeI / 1e7 : wp.longitude,
          radio: radioId,
        });

        // Send to Discord if enabled
        if (this.discordSendEmergency) {
          const waypointInfo = emergencyData.waypoint;
          let message = `🚨 **EMERGENCY / SOS ALERT** 🚨\n`;
          message += `From Node: ${emergencyData.from}\n`;
          if (waypointInfo.name) message += `Location: ${waypointInfo.name}\n`;
          if (waypointInfo.description) message += `Details: ${waypointInfo.description}\n`;
          if (waypointInfo.latitude && waypointInfo.longitude) {
            message += `Coordinates: ${waypointInfo.latitude}, ${waypointInfo.longitude}\n`;
            message += `Map: https://www.google.com/maps?q=${waypointInfo.latitude},${waypointInfo.longitude}`;
          }

          // Send via webhook if enabled
          if (this.discordEnabled && this.discordWebhook) {
            await this.sendToDiscord(message);
          }

          // Send via bot if enabled
          if (this.discordBotEnabled && this.discordClient) {
            await this.sendDiscordBotMessage(message);
          }
        }
      });

      // Store radio reference
      this.radios.set(radioId, {
        protocol: protocolHandler,
        protocolType: protocol,
        port: portPath,
        status: 'connecting',
        nodeNum: null,
        nodeInfo: null,
        channels: new Map(),
        telemetry: {},
        messagesReceived: 0,
        messagesSent: 0,
        errors: 0,
        info: {
          port: portPath,
          connectedAt: new Date()
        }
      });

      // Notify clients that radio is connecting
      this.broadcast({
        type: 'radio-connecting',
        radio: {
          id: radioId,
          name: `Radio ${radioId.substring(0, 8)}`,
          port: portPath,
          protocol: protocol,
          status: 'connecting',
          messagesReceived: 0,
          messagesSent: 0,
          errors: 0,
          info: {
            port: portPath,
            connectedAt: new Date()
          }
        }
      });

      // Connect the protocol handler
      console.log(`⚙️  Connecting radio ${radioId}...`);
      await protocolHandler.connect();
      console.log(`✅ Radio ${radioId} connected successfully`);

      // Update radio status to connected
      const radio = this.radios.get(radioId);
      if (radio) {
        radio.status = 'connected';
      }

      // Notify all clients that connection is complete
      this.broadcast({
        type: 'radio-connected',
        radio: this.getRadioInfo(radioId)
      });

      // Radio is now ready and connected

    } catch (error) {
      console.error(`❌ Failed to connect to ${portPath}:`, error);

      // Clean up any radio entry that was created before the failure
      // Find radio with this port and remove it
      for (const [id, radio] of this.radios.entries()) {
        if (radio.port === portPath) {
          console.log(`🧹 Cleaning up failed radio ${id}`);
          this.radios.delete(id);

          // Notify clients of failure/disconnection
          this.broadcast({
            type: 'radio-disconnected',
            radioId: id
          });
        }
      }

      if (ws) {
        ws.send(JSON.stringify({
          type: 'error',
          error: `Connection failed: ${error.message}`
        }));
      }
    }
  }

  /**
   * True if a port is excluded. Compares resolved device paths, so an exclusion given as a
   * stable /dev/serial/by-id/... link still matches if ttyACM numbering changes after a reboot.
   */
  isPortExcluded(portPath) {
    const target = resolveSerialPath(portPath);
    return this.excludedPorts.some(ex => ex === portPath || resolveSerialPath(ex) === target);
  }

  /**
   * True if a serial port may be opened. With BRIDGE_SERIAL_PORTS set, only the listed ports
   * (compared by resolved path) may be opened: by auto-connect, by the dashboard's auto-scan,
   * or by a manual connect. Without the variable every port is allowed.
   */
  isPortAllowed(portPath) {
    const allow = getSerialAllowlist();
    if (allow.length === 0) return true;
    const target = resolveSerialPath(portPath);
    return allow.some(p => p === portPath || resolveSerialPath(p) === target);
  }

  /**
   * True if a connected radio already uses this port, also when one side is a by-id link
   * and the other the ttyACM device it points to.
   */
  isPortInUse(portPath) {
    const target = resolveSerialPath(portPath);
    return Array.from(this.radios.values()).some(
      radio => radio.port === portPath || resolveSerialPath(radio.port) === target
    );
  }

  /**
   * Auto-scan for radios and connect to them (headless mode)
   */
  async autoScanAndConnect() {
    // Tell dashboards when the server last looked for radios
    this.lastAutoScan = new Date().toISOString();
    this.broadcast({ type: 'auto-scan', at: this.lastAutoScan });

    try {
      // Optional allowlist: BRIDGE_SERIAL_PORTS="/dev/serial/by-id/...,..." (comma-separated).
      // When set, only these ports are auto-connected, by their stable path, and nothing else
      // is ever opened automatically (protects radios owned by other programs, e.g. an RNode).
      // Networked radios first (they are explicitly configured, so the serial allowlist doesn't apply)
      for (const address of this.getTcpRadios()) {
        if (!this.isPortInUse(address)) {
          console.log(`🔌 Auto-connecting to ${address} (TCP radio)...`);
          await this.connectRadio(null, address, 'meshtastic');
        }
      }

      const allow = getSerialAllowlist();
      if (allow.length > 0) {
        for (const p of allow) {
          if (!existsSync(p) || this.isPortExcluded(p)) continue;
          if (!this.isPortInUse(p)) {
            console.log(`🔌 Auto-connecting to ${p} (BRIDGE_SERIAL_PORTS)...`);
            await this.connectRadio(null, p, 'meshtastic');
          }
        }
        return;
      }

      const ports = await SerialPort.list();

      // Filter for actual USB/ACM devices (same filter as listPorts)
      const filteredPorts = ports.filter(port => {
        if (port.path.match(/\/dev\/ttyS\d+$/)) {
          return false;
        }

        // Exclude user-configured excluded ports
        if (this.isPortExcluded(port.path)) {
          return false;
        }

        return (
          port.path.includes('USB') ||
          port.path.includes('ACM') ||
          port.manufacturer?.toLowerCase().includes('silicon') ||
          port.manufacturer?.toLowerCase().includes('uart') ||
          port.manufacturer?.toLowerCase().includes('ch340') ||
          port.manufacturer?.toLowerCase().includes('cp210') ||
          port.manufacturer?.toLowerCase().includes('ftdi')
        );
      });

      if (filteredPorts.length === 0) {
        console.log('🔍 Auto-scan: No USB/ACM serial devices found');
        return;
      }

      console.log(`🔍 Auto-scan: Found ${filteredPorts.length} USB/ACM serial port(s)`);

      // Try to connect to any ports we're not already connected to
      for (const port of filteredPorts) {
        // Check if already connected
        if (!this.isPortInUse(port.path)) {
          console.log(`🔌 Auto-connecting to ${port.path}...`);
          // Call connectRadio without websocket (headless mode)
          await this.connectRadio(null, port.path, 'meshtastic');
        }
      }
    } catch (error) {
      console.error('❌ Error in auto-scan:', error);
    }
  }

  /**
   * Get radio information for broadcasting to clients
   */
  getRadioInfo(radioId) {
    const radio = this.radios.get(radioId);
    if (!radio) return null;

    // Convert channels Map to Array for JSON serialization
    const channels = radio.channels ? Array.from(radio.channels.values()) : [];

    return {
      id: radioId,
      name: radio.nodeInfo?.longName || `Radio ${radioId.substring(0, 8)}`,
      port: radio.port,
      protocol: radio.protocol?.getProtocolName() || radio.protocolType,
      status: radio.status || 'connecting',
      nodeInfo: radio.nodeInfo,
      messagesReceived: radio.messagesReceived,
      messagesSent: radio.messagesSent,
      errors: radio.errors,
      channels: channels,  // Include channel configurations
      ...(radio.telemetry || {}),
      protocolMetadata: radio.protocol?.getProtocolMetadata(),
      info: radio.info
    };
  }

  /**
   * Handle radio disconnection (graceful cleanup)
   */
  handleRadioDisconnect(radioId) {
    try {
      const radio = this.radios.get(radioId);
      if (radio) {
        console.log(`🔌 Cleaning up radio ${radioId}...`);

        // Remove from map
        this.radios.delete(radioId);

        // Notify all clients
        this.broadcast({
          type: 'radio-disconnected',
          radioId: radioId
        });

        console.log(`✅ Radio ${radioId} cleaned up successfully`);
      }
    } catch (error) {
      console.error(`❌ Error cleaning up radio ${radioId}:`, error);
    }
  }

  /**
   * Perform periodic memory cleanup to prevent unbounded growth
   * Runs every 10 minutes to clean up old data
   */
  performMemoryCleanup() {
    try {
      // Drop stored nodes/messages past their retention, expire held messages
      this.store.prune();
      this.mailbox.prune();

      const now = Date.now();
      const oneHourAgo = now - (60 * 60 * 1000); // 1 hour in milliseconds

      // Clean up old seen message IDs (older than 1 hour)
      let cleanedCount = 0;
      for (const [messageId, timestamp] of this.seenMessageTimestamps.entries()) {
        if (timestamp < oneHourAgo) {
          this.seenMessageIds.delete(messageId);
          this.seenMessageTimestamps.delete(messageId);
          cleanedCount++;
        }
      }

      if (cleanedCount > 0) {
        console.log(`🧹 Memory cleanup: Removed ${cleanedCount} old message IDs from deduplication cache`);
      }

      // Report current memory usage
      const memUsage = {
        consoleBuffer: this.consoleBuffer.length,
        messageHistory: this.messageHistory.length,
        seenMessageIds: this.seenMessageIds.size,
        connectedRadios: this.radios.size,
        wsClients: this.clients.size
      };

      console.log(`📊 Memory stats: Console=${memUsage.consoleBuffer}/${this.maxConsoleBuffer}, ` +
                  `Messages=${memUsage.messageHistory}/${this.maxHistorySize}, ` +
                  `Dedup=${memUsage.seenMessageIds}/${this.maxSeenMessages}, ` +
                  `Radios=${memUsage.connectedRadios}, Clients=${memUsage.wsClients}`);

    } catch (error) {
      console.error(`❌ Error during memory cleanup:`, error);
    }
  }

  /**
   * Truncate message to fit within Meshtastic's 512-byte limit
   * Accounts for UTF-8 encoding where some characters are multiple bytes
   * @param {string} message - Message to truncate
   * @param {number} maxBytes - Maximum bytes (default 480 to leave buffer)
   * @returns {string} - Truncated message
   */
  truncateForMeshtastic(message, maxBytes = 480) {
    if (!message) return '';

    // Quick check - if message is short, no need to truncate
    if (message.length < 200) {
      const byteSize = Buffer.byteLength(message, 'utf8');
      if (byteSize <= maxBytes) {
        return message;
      }
    }

    // Need to truncate - use smart truncation
    const encoder = new TextEncoder();
    let truncated = message;
    let bytes = encoder.encode(truncated);

    // If message is too long, truncate character by character until it fits
    if (bytes.length > maxBytes) {
      // Leave room for "..." indicator (3 bytes)
      const targetBytes = maxBytes - 6;

      // Binary search for optimal length
      let low = 0;
      let high = truncated.length;
      let bestLength = 0;

      while (low <= high) {
        const mid = Math.floor((low + high) / 2);
        const testString = truncated.substring(0, mid);
        const testBytes = encoder.encode(testString);

        if (testBytes.length <= targetBytes) {
          bestLength = mid;
          low = mid + 1;
        } else {
          high = mid - 1;
        }
      }

      truncated = message.substring(0, bestLength).trim() + '…';
    }

    return truncated;
  }

  /**
   * Handle message packets from radio (protocol-agnostic)
   * Packet is normalized by protocol handler
   */
  /**
   * Check if a channel is the default public channel (PSK: AQ==)
   */
  isPublicChannel(radioId, channelIndex) {
    const radio = this.radios.get(radioId);
    if (!radio || !radio.channels) {
      return false;
    }

    const channel = radio.channels.get(channelIndex);
    if (!channel) {
      return false;
    }

    // Check if channel PSK matches the default public channel PSK
    // Handle both nested (settings.psk) and flat (psk) structures
    const psk = channel.settings?.psk || channel.psk || '';
    return psk === this.publicChannelPSK;
  }

  handleMessagePacket(radioId, portPath, packet, protocol) {
    try {
      console.log(`📨 Message packet from ${radioId} (${protocol}):`, {
        id: packet.id,
        from: packet.from,
        to: packet.to,
        channel: packet.channel,
        text: packet.text
      });

      // Increment message received counter for this radio
      const radio = this.radios.get(radioId);
      if (radio) {
        radio.messagesReceived = (radio.messagesReceived || 0) + 1;
      }

      // Extract text from normalized packet
      const text = packet.text;

      if (text && typeof text === 'string' && text.length > 0) {
        // Duplicate check FIRST: when two of the bridge's radios hear the same packet (same
        // mesh, or overlapping meshes), handle it once. This used to run after command
        // detection, so a command heard by both radios was answered twice.
        if (packet.id && this.seenMessageIds.has(packet.id)) {
          console.log(`🔁 Duplicate message ${packet.id} ignored (already processed)`);
          // Notify clients about duplicate detection for statistics
          this.broadcast({
            type: 'message-duplicate',
            messageId: packet.id
          });
          return;
        }

        if (packet.id) {
          // Mark message as seen with timestamp for age-based cleanup
          this.seenMessageIds.add(packet.id);
          this.seenMessageTimestamps.set(packet.id, Date.now());

          // Limit size of seen messages set to prevent memory leak
          if (this.seenMessageIds.size > this.maxSeenMessages) {
            const firstId = this.seenMessageIds.values().next().value;
            this.seenMessageIds.delete(firstId);
            this.seenMessageTimestamps.delete(firstId);
          }
        }

        // Phone alerts for DMs to the bridge and #sos (before any filtering below, so a
        // command or a public-channel block can't swallow an SOS)
        this.maybeAlertForMessage(radioId, packet, text);

        // ===== PUBLIC CHANNEL FILTER =====
        // Check if this is on the default public channel and public channel is disabled
        if (this.disablePublicChannel && this.isPublicChannel(radioId, packet.channel)) {
          console.log(`🚫 Public channel disabled - ignoring message on channel ${packet.channel} (PSK: AQ==)`);
          // Still store in message history for GUI visibility, but don't process/forward
          const message = {
            id: packet.id || `msg-${Date.now()}`,
            timestamp: new Date(),
            from: packet.from,
            to: packet.to,
            channel: packet.channel || 0,
            text: text,
            radioId: radioId,
            portPath: portPath,
            protocol: protocol,
            type: packet.type,
            forwarded: false,
            blocked: true // Mark as blocked for UI indication
          };

          this.messageHistory.push(message);
          if (this.messageHistory.length > this.maxHistorySize) {
            this.messageHistory.shift();
          }
          this.store.scheduleSave();

          this.broadcast({
            type: 'message',
            message: message
          });

          return; // Don't process or forward
        }

        // ===== COMMAND DETECTION =====
        // Check if this is a command (starts with command prefix)
        if (this.commandsEnabled && text.trim().startsWith(this.commandPrefix)) {
          console.log(`🤖 Command detected: ${text}`);
          this.handleCommand(radioId, packet.channel, packet.from, text.trim());
          return; // Don't forward commands - consume them
        }

        // Check if this message is FROM one of our bridge radios (forwarding loop prevention)
        const isFromOurBridgeRadio = Array.from(this.radios.values()).some(
          radio => radio.nodeNum === packet.from
        );

        if (isFromOurBridgeRadio) {
          console.log(`🔁 Message from our own bridge radio ${packet.from}, skipping forward to prevent loop`);
          // Still show in GUI but don't forward
        }

        const message = {
          id: packet.id || `msg-${Date.now()}`,
          timestamp: new Date(), // Always use current time to maintain correct message order
          from: packet.from,
          to: packet.to,
          channel: packet.channel || 0,
          text: text,
          radioId: radioId,
          portPath: portPath,
          protocol: protocol,
          type: packet.type,
          forwarded: isFromOurBridgeRadio // Mark if this was forwarded by us
        };

        console.log(`💬 Text message from ${packet.from}: "${text}"`);

        // Add to history
        this.messageHistory.push(message);
        if (this.messageHistory.length > this.maxHistorySize) {
          this.messageHistory.shift();
        }
        this.store.scheduleSave();

        // Broadcast to all connected clients
        this.broadcast({
          type: 'message',
          message: message
        });

        // Broadcast updated radio stats
        if (radio) {
          this.broadcast({
            type: 'radio-updated',
            radio: this.getRadioInfo(radioId)
          });
        }

        // Publish to MQTT if enabled (only for received messages, not our own)
        if (!isFromOurBridgeRadio && this.mqttEnabled) {
          this.publishToMQTT(packet.channel, {
            from: packet.from,
            text: text,
            rssi: packet.rssi,
            snr: packet.snr
          });
        }

        // BRIDGE: Forward to all OTHER radios ONLY if message is NOT from our bridge
        if (!isFromOurBridgeRadio) {
          console.log(`🌉 Forwarding message to other radios (source channel: ${packet.channel})`);
          this.forwardToOtherRadios(radioId, text, packet.channel);
        } else {
          console.log(`🔁 Not forwarding - message from our bridge radio`);
        }
      } else {
        console.log(`📦 Non-text packet or empty data:`, packet.data);
      }
    } catch (error) {
      console.error('❌ Error handling message packet:', error, packet);
    }
  }

  /**
   * Handle node info announcement packets
   * Forwards node announcements to other radios if enabled
   */
  handleNodeInfoPacket(radioId, packet) {
    try {
      if (!this.forwardNodeInfo) {
        // Node info forwarding disabled
        return;
      }

      console.log(`📡 Node info packet from ${radioId}:`, {
        from: packet.from,
        longName: packet.data?.longName,
        channel: packet.channel
      });

      // Check if this is from one of our bridge radios (prevent forwarding our own announcements)
      const isFromOurBridgeRadio = Array.from(this.radios.values()).some(
        radio => radio.nodeNum === packet.from
      );

      if (isFromOurBridgeRadio) {
        console.log(`🔁 Node info from our own bridge radio ${packet.from}, skipping forward`);
        return;
      }

      // Rate limiting: Only forward each node's announcement once per 5 minutes
      const nodeId = packet.from.toString();
      const lastForward = this.forwardNodeInfoRateLimit.get(nodeId);
      const now = Date.now();

      if (lastForward && (now - lastForward) < 300000) { // 5 minutes
        console.log(`⏱️  Rate limit: Node ${nodeId} announcement forwarded ${Math.floor((now - lastForward) / 1000)}s ago, skipping`);
        return;
      }

      // Mark as forwarded
      this.forwardNodeInfoRateLimit.set(nodeId, now);

      // Clean up old entries (keep only last 100 nodes)
      if (this.forwardNodeInfoRateLimit.size > 100) {
        const firstKey = this.forwardNodeInfoRateLimit.keys().next().value;
        this.forwardNodeInfoRateLimit.delete(firstKey);
      }

      console.log(`🌉 Forwarding node info to other radios (node: ${packet.data?.shortName || packet.from})`);
      this.forwardNodeInfoToOtherRadios(radioId, packet);
    } catch (error) {
      console.error('❌ Error handling node info packet:', error, packet);
    }
  }

  /**
   * Handle command messages (messages starting with command prefix)
   */
  async handleCommand(radioId, channel, fromNode, commandText) {
    try {
      const radio = this.radios.get(radioId);
      if (!radio) {
        console.error(`❌ Radio ${radioId} not found for command`);
        return;
      }

      // Check rate limiting
      if (this.isRateLimited(fromNode)) {
        console.log(`⚠️  Rate limit exceeded for node ${fromNode}`);
        // Rate limit exceeded - silently drop command
        console.log(`⚠️  Rate limit exceeded for node ${fromNode} - command dropped`);
        return;
      }

      // Parse command
      const command = commandText.substring(this.commandPrefix.length).trim().toLowerCase();
      const args = command.split(/\s+/);
      const cmd = args[0];
      const cmdArgs = args.slice(1);

      console.log(`🤖 Processing command: ${cmd} with args:`, cmdArgs);

      // Check if command is enabled
      if (!this.enabledCommands.includes(cmd)) {
        console.log(`⚠️  Command not enabled: ${cmd}`);
        // Unknown command - silently drop
        console.log(`❓ Unknown command: ${cmd}`);
        return;
      }

      // Route to appropriate command handler
      let response = '';
      switch (cmd) {
        case 'ping':
          response = await this.cmdPing();
          break;
        case 'msg':
          response = await this.cmdMsg(fromNode, commandText);
          break;
        case 'help':
          console.log(`🤖 [DEBUG] Executing help command...`);
          response = await this.cmdHelp();
          console.log(`🤖 [DEBUG] Help response generated:`, response ? `${response.substring(0, 100)}...` : 'EMPTY');
          break;
        case 'status':
          response = await this.cmdStatus();
          break;
        case 'time':
          response = await this.cmdTime();
          break;
        case 'uptime':
          response = await this.cmdUptime();
          break;
        case 'version':
          response = await this.cmdVersion();
          break;
        case 'weather':
          response = await this.cmdWeather(cmdArgs);
          break;
        case 'forecast':
          response = await this.cmdForecast(cmdArgs);
          break;
        case 'alerts':
        case 'nws':
          response = await this.cmdAlerts(cmdArgs);
          break;
        case 'radios':
          response = await this.cmdRadios();
          break;
        case 'channels':
          response = await this.cmdChannels(radioId);
          break;
        case 'stats':
          response = await this.cmdStats();
          break;
        case 'nodes':
          response = await this.cmdNodes();
          break;
        case 'ai':
        case 'ask':
          response = await this.cmdAI(fromNode, cmdArgs);
          break;
        case 'email':
          response = await this.cmdEmail(fromNode, cmdArgs);
          break;
        case 'discord':
          response = await this.cmdDiscord(fromNode, cmdArgs);
          break;
        case 'notify':
          response = await this.cmdNotify(fromNode, cmdArgs);
          break;
        default:
          response = `❓ Unknown command: ${cmd}\nTry ${this.commandPrefix}help`;
      }

      console.log(`🤖 [DEBUG] Response value:`, response ? `"${response.substring(0, 50)}..."` : `NULL/EMPTY (type: ${typeof response})`);

      if (response) {
        // Truncate response to fit within Meshtastic's byte limit
        const truncatedResponse = this.truncateForMeshtastic(response);
        console.log(`🤖 Sending response: ${truncatedResponse.substring(0, 100)}...`);

        // wantAck on a channel broadcast: the radio retransmits (up to 3 times) until it hears a
        // neighbour rebroadcast the reply (an "implicit ACK"), then confirms it. Without wantAck the
        // radio sends once, confirms nothing, and one lost packet is a lost reply.
        const sentAt = Date.now();
        try {
          await radio.protocol.sendMessage(truncatedResponse, channel, { wantAck: true });
          console.log(`✅ Command reply confirmed by the mesh after ${((Date.now() - sentAt) / 1000).toFixed(1)} s`);
        } catch (error) {
          console.error(`⚠️  Command reply not confirmed after ${((Date.now() - sentAt) / 1000).toFixed(1)} s: ${error?.message || error}`);
        }
      } else {
        console.log(`🤖 [DEBUG] No response to send (response was falsy)`);
      }

    } catch (error) {
      console.error('❌ Error handling command:', error);
      // Don't crash - commands should be fire-and-forget
    }
  }

  /**
   * Check if user is rate limited (returns true if exceeded limit)
   */
  isRateLimited(nodeId) {
    const now = Date.now();
    const usage = this.commandUsage.get(nodeId) || [];

    // Filter to only recent usage (last minute)
    const recentUsage = usage.filter(timestamp => now - timestamp < 60000);

    // Check if limit exceeded
    if (recentUsage.length >= this.commandRateLimit) {
      return true;
    }

    // Add current usage
    recentUsage.push(now);
    this.commandUsage.set(nodeId, recentUsage);

    // Clean up old entries periodically
    if (this.commandUsage.size > 100) {
      for (const [key, timestamps] of this.commandUsage.entries()) {
        const recent = timestamps.filter(t => now - t < 60000);
        if (recent.length === 0) {
          this.commandUsage.delete(key);
        }
      }
    }

    return false;
  }

  /**
   * Command: #ping - Check if bridge is alive
   */
  async cmdPing() {
    return '🏓 Pong! Bridge is alive and running.';
  }

  /**
   * Command: #help - List available commands
   */
  async cmdHelp() {
    const commands = [
      `${this.commandPrefix}ping - Check if bridge is alive`,
      `${this.commandPrefix}help - Show this help message`,
      `${this.commandPrefix}status - Bridge status & info`,
      `${this.commandPrefix}time - Current date/time`,
      `${this.commandPrefix}uptime - Bridge uptime`,
      `${this.commandPrefix}version - Software version`,
      `${this.commandPrefix}weather [location] - Current weather`,
      `${this.commandPrefix}forecast [location] - 48-hour forecast`,
      `${this.commandPrefix}alerts [state|zip] - NWS weather alerts`,
      `${this.commandPrefix}radios - List connected radios`,
      `${this.commandPrefix}channels - List bridge channels`,
      `${this.commandPrefix}stats - Message statistics`,
      `${this.commandPrefix}nodes - List known nodes`,
      `${this.commandPrefix}msg <name|!id> <text> - Hold a message until the node is heard`
    ];

    // Add AI commands if enabled
    if (this.aiEnabled) {
      commands.push(`${this.commandPrefix}ai [question] - Ask AI assistant`);
      commands.push(`${this.commandPrefix}ask [question] - Ask AI assistant`);
    }

    // Add communication commands if enabled
    if (this.emailEnabled) {
      commands.push(`${this.commandPrefix}email [message] - Send email`);
    }
    if (this.discordEnabled) {
      commands.push(`${this.commandPrefix}discord [message] - Send to Discord`);
    }
    if (this.emailEnabled || this.discordEnabled) {
      commands.push(`${this.commandPrefix}notify [message] - Send to all`);
    }

    return `📖 Bridge Commands:\n${commands.join('\n')}`;
  }

  /**
   * Command: #status - Bridge status and info
   */
  async cmdStatus() {
    const uptimeStr = this.getUptimeString();
    const radioCount = this.radios.size;
    const messageCount = this.messageHistory.length;

    return `📊 Bridge Status:\n` +
           `Radios: ${radioCount} connected\n` +
           `Messages: ${messageCount} in history\n` +
           `Uptime: ${uptimeStr}\n` +
           `Version: 2.0.0-alpha`;
  }

  /**
   * Command: #time - Current date and time
   */
  async cmdTime() {
    const now = new Date();
    return `🕐 ${now.toLocaleString('en-US', {
      weekday: 'short',
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: true
    })}`;
  }

  /**
   * Command: #uptime - Bridge uptime
   */
  async cmdUptime() {
    return `⏱️ Bridge uptime: ${this.getUptimeString()}`;
  }

  /**
   * Command: #version - Software version
   */
  async cmdVersion() {
    return `🔖 Meshtastic Bridge GUI Alpha 25.11\n` +
           `Node.js ${process.version}\n` +
           `Platform: ${process.platform}`;
  }

  /**
   * Command: #weather [location] - Get current weather
   * Uses Open-Meteo API (free, no API key required, no rate limits)
   * Supports: city name, "city, state", state code
   * Examples: #weather Seattle | #weather Seattle, WA
   */
  async cmdWeather(args) {
    // Parse and validate location input
    let location;

    if (args.length === 0) {
      return `❌ Please provide a location\nEx: #weather Seattle, WA`;
    }

    // Join args and normalize
    location = args.join(' ').trim().replace(/\s+/g, ' ');

    // Validate location format
    if (!this.isValidLocation(location)) {
      return `❌ Invalid location\nEx: #weather Seattle, WA`;
    }

    try {
      // Step 1: Geocode location with retry logic
      const geoResult = await this.geocodeLocation(location);
      if (!geoResult) {
        return `❌ Location not found: ${location}`;
      }

      const { lat, lon, placeName } = geoResult;

      // Step 2: Get weather for coordinates
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 15000);

      const weatherUrl = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m,relative_humidity_2m,weather_code,wind_speed_10m&temperature_unit=fahrenheit&wind_speed_unit=mph&forecast_days=1`;

      const weatherResponse = await fetch(weatherUrl, {
        headers: { 'User-Agent': 'MeshBridgeGUI/1.0' },
        signal: controller.signal
      });

      clearTimeout(timeoutId);

      if (!weatherResponse.ok) {
        return `❌ Weather service error`;
      }

      const weatherData = await weatherResponse.json();
      const current = weatherData.current;

      // Map WMO weather codes to descriptions
      const weatherCodes = {
        0: 'Clear', 1: 'Mostly Clear', 2: 'Partly Cloudy', 3: 'Cloudy',
        45: 'Foggy', 48: 'Foggy', 51: 'Light Drizzle', 53: 'Drizzle',
        55: 'Heavy Drizzle', 61: 'Light Rain', 63: 'Rain', 65: 'Heavy Rain',
        71: 'Light Snow', 73: 'Snow', 75: 'Heavy Snow', 80: 'Light Showers',
        81: 'Showers', 82: 'Heavy Showers', 95: 'Thunderstorm'
      };
      const condition = weatherCodes[current.weather_code] || 'Unknown';

      // Build compact response for Meshtastic (237 byte limit)
      let result = `🌤️ ${placeName}\n`;
      result += `${condition} ${Math.round(current.temperature_2m)}°F\n`;
      result += `💧${current.relative_humidity_2m}% 💨${Math.round(current.wind_speed_10m)}mph`;

      return result;

    } catch (error) {
      console.error('Weather fetch error:', error);

      // Provide short error messages for Meshtastic 237-byte limit
      if (error.name === 'AbortError') {
        return `❌ Request timeout`;
      } else if (error.code === 'ENOTFOUND' || error.code === 'EAI_AGAIN') {
        return `❌ DNS error`;
      } else if (error.code === 'ETIMEDOUT' || error.code === 'ECONNREFUSED') {
        return `❌ Connection timeout`;
      } else {
        return `❌ Weather error`;
      }
    }
  }

  /**
   * Command: #forecast [location] - Get 48-hour weather forecast
   * Uses Open-Meteo API (free, no API key required, no rate limits)
   * Examples: #forecast Seattle | #forecast Seattle, WA
   */
  async cmdForecast(args) {
    // Parse and validate location input
    let location;

    if (args.length === 0) {
      return `❌ Please provide a location\nEx: #forecast Seattle, WA`;
    }

    // Join args and normalize
    location = args.join(' ').trim().replace(/\s+/g, ' ');

    // Validate location format
    if (!this.isValidLocation(location)) {
      return `❌ Invalid location\nEx: #forecast Seattle, WA`;
    }

    try {
      // Step 1: Geocode location with retry logic
      const geoResult = await this.geocodeLocation(location);
      if (!geoResult) {
        return `❌ Location not found: ${location}`;
      }

      const { lat, lon, placeName } = geoResult;

      // Step 2: Get 48-hour forecast (hourly data for next 48 hours)
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 15000);

      const forecastUrl = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&hourly=temperature_2m,precipitation_probability,weather_code&temperature_unit=fahrenheit&forecast_days=2&timezone=auto`;

      const forecastResponse = await fetch(forecastUrl, {
        headers: { 'User-Agent': 'MeshBridgeGUI/1.0' },
        signal: controller.signal
      });

      clearTimeout(timeoutId);

      if (!forecastResponse.ok) {
        return `❌ Forecast service error`;
      }

      const forecastData = await forecastResponse.json();
      const hourly = forecastData.hourly;

      // Get current hour and next 48 hours
      const now = new Date();
      const currentHour = now.getHours();

      // Sample key hours: now, +12h, +24h, +36h, +48h (5 data points)
      const keyHours = [0, 12, 24, 36, 47]; // indices in hourly array

      // Map WMO weather codes to short symbols
      const weatherSymbols = {
        0: '☀️', 1: '🌤️', 2: '⛅', 3: '☁️',
        45: '🌫️', 48: '🌫️', 51: '🌦️', 53: '🌧️',
        55: '🌧️', 61: '🌧️', 63: '🌧️', 65: '⛈️',
        71: '🌨️', 73: '🌨️', 75: '❄️', 80: '🌦️',
        81: '🌧️', 82: '⛈️', 95: '⚡'
      };

      // Build compact 48h forecast
      let result = `📅 48h Forecast: ${placeName}\n`;

      keyHours.forEach((idx) => {
        if (idx < hourly.time.length) {
          const time = new Date(hourly.time[idx]);
          const temp = Math.round(hourly.temperature_2m[idx]);
          const precip = hourly.precipitation_probability[idx];
          const code = hourly.weather_code[idx];
          const symbol = weatherSymbols[code] || '🌡️';

          // Format: "Mon 2PM: 52°F 🌧️ 80%"
          const dayName = time.toLocaleDateString('en-US', { weekday: 'short' });
          const hour = time.getHours();
          const ampm = hour >= 12 ? 'PM' : 'AM';
          const hour12 = hour % 12 || 12;

          result += `${dayName} ${hour12}${ampm}: ${temp}°F ${symbol} ${precip}%\n`;
        }
      });

      return result.trim();

    } catch (error) {
      console.error('Forecast fetch error:', error);

      // Provide short error messages for Meshtastic 237-byte limit
      if (error.name === 'AbortError') {
        return `❌ Request timeout`;
      } else if (error.code === 'ENOTFOUND' || error.code === 'EAI_AGAIN') {
        return `❌ DNS error`;
      } else if (error.code === 'ETIMEDOUT' || error.code === 'ECONNREFUSED') {
        return `❌ Connection timeout`;
      } else {
        return `❌ Forecast error`;
      }
    }
  }

  /**
   * Validates location format (city, state, zipcode)
   */
  isValidLocation(location) {
    if (!location || location.length === 0) {
      return false;
    }

    // Check for overly long input (potential abuse)
    if (location.length > 100) {
      return false;
    }

    // Allow alphanumeric, spaces, commas, hyphens, periods (for normal location names)
    const validPattern = /^[a-zA-Z0-9\s,.\-]+$/;
    if (!validPattern.test(location)) {
      return false;
    }

    // If it looks like a zipcode, validate format
    const zipcodePattern = /^\d{5}(-\d{4})?$/;
    if (/^\d/.test(location)) {
      return zipcodePattern.test(location);
    }

    return true;
  }

  /**
   * Geocode location with retry logic (handles network hiccups)
   * Returns: { lat, lon, placeName } or null on failure
   */
  async geocodeLocation(location, maxRetries = 3) {
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 15000); // 15 second timeout

        const geocodeUrl = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(location)}&count=1&language=en&format=json`;

        const response = await fetch(geocodeUrl, {
          headers: { 'User-Agent': 'MeshBridgeGUI/1.0' },
          signal: controller.signal
        });

        clearTimeout(timeoutId);

        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`);
        }

        const data = await response.json();

        if (!data.results || data.results.length === 0) {
          return null; // Location not found
        }

        const place = data.results[0];
        return {
          lat: place.latitude,
          lon: place.longitude,
          placeName: place.name + (place.admin1 ? `, ${place.admin1}` : '')
        };

      } catch (error) {
        console.error(`Geocoding attempt ${attempt}/${maxRetries} failed:`, error.message);

        // If this was the last attempt, throw the error
        if (attempt === maxRetries) {
          throw error;
        }

        // Wait before retrying (exponential backoff: 2s, 4s)
        const delay = Math.pow(2, attempt) * 1000;
        await new Promise(resolve => setTimeout(resolve, delay));
      }
    }
  }

  /**
   * Command: #alerts [state|zipcode] - Get NWS weather alerts
   * Examples: #alerts CA | #alerts 98101 | #alerts WA
   */
  async cmdAlerts(args) {
    if (args.length === 0) {
      return `❌ Provide state code or zip code\nEx: #alerts CA or #alerts 98101`;
    }

    const location = args.join(' ').trim();

    try {
      let url;
      let locationLabel;

      // Check if input is a 5-digit zip code
      if (/^\d{5}$/.test(location)) {
        // Geocode zip code with retry logic
        const geoResult = await this.geocodeLocation(location);
        if (!geoResult) {
          return `❌ Zip code not found: ${location}`;
        }

        const { lat, lon } = geoResult;
        locationLabel = location;

        // Use NWS point-based alerts API
        url = `https://api.weather.gov/alerts/active?point=${lat.toFixed(4)},${lon.toFixed(4)}`;

      } else if (/^[A-Z]{2}$/i.test(location)) {
        // State code (2 letters)
        const stateCode = location.toUpperCase();
        locationLabel = stateCode;
        url = `https://api.weather.gov/alerts/active?area=${stateCode}`;

      } else {
        return `❌ Use 2-letter state code or 5-digit zip\nEx: #alerts WA or #alerts 98101`;
      }

      // Fetch alerts from NWS
      const response = await fetch(url, {
        headers: {
          'User-Agent': 'MeshBridgeGUI/1.0 (Emergency Alert System)',
          'Accept': 'application/geo+json',
        }
      });

      if (!response.ok) {
        if (response.status === 404) {
          return `❌ Invalid location: ${location}`;
        }
        return `❌ NWS service unavailable (${response.status})`;
      }

      const data = await response.json();
      const alerts = data.features || [];

      if (alerts.length === 0) {
        return `✅ No active alerts for ${locationLabel}`;
      }

      // Format top 3 alerts (to fit in message size limit)
      const topAlerts = alerts.slice(0, 3);
      let message = `🌩️ NWS Alerts for ${locationLabel} (${alerts.length}):\n`;

      topAlerts.forEach((feature, idx) => {
        const props = feature.properties;
        const severity = props.severity || 'Unknown';
        const event = props.event || 'Alert';
        const area = props.areaDesc || 'Unknown area';

        // Shorten area description if too long
        const shortArea = area.length > 30 ? area.substring(0, 27) + '...' : area;

        message += `${idx + 1}. ${event}\n`;
        message += `   ${shortArea}\n`;
        message += `   Severity: ${severity}\n`;
      });

      if (alerts.length > 3) {
        message += `\n+${alerts.length - 3} more alerts`;
      }

      return message;

    } catch (error) {
      console.error('NWS alerts fetch error:', error);

      // Short error messages for Meshtastic
      if (error.name === 'AbortError') {
        return `❌ Request timeout`;
      } else if (error.code === 'ETIMEDOUT' || error.code === 'ECONNREFUSED') {
        return `❌ Connection timeout`;
      } else {
        return `❌ Alert fetch error`;
      }
    }
  }

  /**
   * Command: #radios - List connected radios
   */
  async cmdRadios() {
    if (this.radios.size === 0) {
      return '📻 No radios connected';
    }

    const radioList = Array.from(this.radios.entries()).map(([id, radio]) => {
      const shortId = id.substring(0, 8);
      const nodeNum = radio.nodeNum ? `!${radio.nodeNum.toString(16)}` : 'unknown';
      return `📻 ${shortId} (${nodeNum}) on ${radio.port}`;
    });

    return `Connected Radios (${this.radios.size}):\n${radioList.join('\n')}`;
  }

  /**
   * Command: #channels - List configured channels on this bridge
   */
  async cmdChannels(radioId) {
    const radio = this.radios.get(radioId);
    if (!radio || !radio.channels || radio.channels.size === 0) {
      return '⚠️ No channel info available';
    }

    const channelList = Array.from(radio.channels.entries()).map(([idx, ch]) => {
      const name = ch.name || '(unnamed)';
      const role = ch.role === 1 ? 'PRI' : ch.role === 0 ? 'SEC' : 'DIS';
      return `[${idx}] ${name} (${role})`;
    });

    return `🔐 Bridge Channels:\n${channelList.join('\n')}`;
  }

  /**
   * Command: #stats - Message statistics
   */
  async cmdStats() {
    const totalMessages = this.messageHistory.length;
    const uniqueNodes = new Set(this.messageHistory.map(m => m.from)).size;

    // Calculate messages per radio
    const radioStats = new Map();
    for (const msg of this.messageHistory) {
      const count = radioStats.get(msg.radioId) || 0;
      radioStats.set(msg.radioId, count + 1);
    }

    let statsText = `📊 Message Statistics:\n` +
                   `Total: ${totalMessages} messages\n` +
                   `Unique nodes: ${uniqueNodes}\n`;

    if (radioStats.size > 0) {
      statsText += `Per Radio:\n`;
      for (const [radioId, count] of radioStats.entries()) {
        const shortId = radioId.substring(0, 8);
        statsText += `  ${shortId}: ${count} msgs\n`;
      }
    }

    return statsText.trim();
  }

  /**
   * Command: #nodes - List known nodes
   */
  async cmdNodes() {
    // Get unique nodes from message history
    const nodes = new Map();

    for (const msg of this.messageHistory) {
      if (!nodes.has(msg.from)) {
        nodes.set(msg.from, {
          nodeNum: msg.from,
          lastSeen: msg.timestamp,
          messageCount: 1
        });
      } else {
        const node = nodes.get(msg.from);
        node.messageCount++;
        if (msg.timestamp > node.lastSeen) {
          node.lastSeen = msg.timestamp;
        }
      }
    }

    if (nodes.size === 0) {
      return '👥 No nodes seen yet';
    }

    const nodeList = Array.from(nodes.entries())
      .sort((a, b) => b[1].lastSeen - a[1].lastSeen)
      .slice(0, 10) // Top 10 most recent
      .map(([nodeNum, info]) => {
        const hexId = `!${nodeNum.toString(16)}`;
        const timeAgo = this.getTimeAgo(info.lastSeen);
        return `${hexId} (${info.messageCount} msgs, ${timeAgo})`;
      });

    return `👥 Known Nodes (${nodes.size} total, showing 10):\n${nodeList.join('\n')}`;
  }

  /**
   * Command: #ai / #ask - Ask AI assistant (requires Ollama)
   */
  async cmdAI(fromNode, args) {
    // Check if AI is enabled
    if (!this.aiEnabled) {
      return '🤖 AI assistant is disabled. Enable it in bridge configuration.';
    }

    // Parse question
    const question = args.join(' ').trim();
    if (!question) {
      return `💭 Usage: ${this.commandPrefix}ai [your question]`;
    }

    // Check AI-specific rate limiting (stricter than regular commands)
    if (this.isAIRateLimited(fromNode)) {
      return `⚠️ AI rate limit exceeded. Max ${this.aiRateLimit} AI queries per minute.`;
    }

    try {
      console.log(`🤖 AI query from node ${fromNode}: "${question}"`);

      // Call Ollama API with timeout
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), this.aiTimeout);

      const response = await fetch(`${this.aiEndpoint}/api/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: this.aiModel,
          prompt: question,
          system: this.aiSystemPrompt,
          stream: false,
          keep_alive: this.aiKeepAlive,
          options: {
            temperature: 0.7,
            num_predict: this.aiMaxTokens
          }
        }),
        signal: controller.signal,
        agent: this.httpsAgent
      });

      clearTimeout(timeout);

      if (!response.ok) {
        console.error(`AI API error: ${response.status}`);
        return '❌ AI service error. Check Ollama is running.';
      }

      const data = await response.json();
      let answer = data.response.trim();

      // Truncate if too long (Meshtastic limit)
      if (answer.length > this.aiMaxResponseLength) {
        answer = answer.substring(0, this.aiMaxResponseLength - 3) + '...';
      }

      console.log(`🤖 AI response: "${answer}"`);
      return `🤖 ${answer}`;

    } catch (error) {
      if (error.name === 'AbortError') {
        console.error('AI query timeout');
        return '⏱️ AI timeout. Try a simpler question.';
      }
      console.error('AI error:', error);
      if (error.code === 'ECONNREFUSED') {
        return '❌ AI offline. Is Ollama running?';
      }
      return '❌ AI error. Check logs.';
    }
  }

  /**
   * Check if user is AI rate limited (stricter than regular commands)
   */
  isAIRateLimited(nodeId) {
    const now = Date.now();
    const usage = this.aiUsage.get(nodeId) || [];

    // Filter to only recent usage (last minute)
    const recentUsage = usage.filter(timestamp => now - timestamp < 60000);

    // Check if limit exceeded
    if (recentUsage.length >= this.aiRateLimit) {
      return true;
    }

    // Add current usage
    recentUsage.push(now);
    this.aiUsage.set(nodeId, recentUsage);

    // Clean up old entries periodically
    if (this.aiUsage.size > 100) {
      for (const [key, timestamps] of this.aiUsage.entries()) {
        const recent = timestamps.filter(t => now - t < 60000);
        if (recent.length === 0) {
          this.aiUsage.delete(key);
        }
      }
    }

    return false;
  }

  /**
   * Send email notification
   */
  async cmdEmail(fromNode, args) {
    // Check if email is enabled
    if (!this.emailEnabled) {
      return '📧 Email notifications are disabled. Enable in bridge configuration.';
    }

    // Parse message
    const message = args.join(' ').trim();
    if (!message) {
      return `📧 Usage: ${this.commandPrefix}email [your message]`;
    }

    try {
      console.log(`📧 Email request from node ${fromNode}: "${message}"`);

      // Get node info for sender identification
      const nodeName = this.getNodeName(fromNode) || `Node ${fromNode.toString(16)}`;

      // Create transporter
      const transporter = nodemailer.createTransport({
        host: this.emailHost,
        port: this.emailPort,
        secure: this.emailSecure,
        auth: {
          user: this.emailUser,
          pass: this.emailPassword
        }
      });

      // Send email
      const info = await transporter.sendMail({
        from: this.emailFrom || this.emailUser,
        to: this.emailTo,
        subject: `${this.emailSubjectPrefix} Message from ${nodeName}`,
        text: `Message from ${nodeName} (${fromNode.toString(16)}):\n\n${message}\n\nSent via Meshtastic Bridge`,
        html: `<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
          <h2 style="color: #4F46E5;">Meshtastic Bridge Message</h2>
          <p><strong>From:</strong> ${nodeName} (${fromNode.toString(16)})</p>
          <div style="background: #F3F4F6; padding: 15px; border-radius: 8px; margin: 20px 0;">
            <p style="margin: 0; white-space: pre-wrap;">${message}</p>
          </div>
          <p style="color: #6B7280; font-size: 12px;">Sent via Meshtastic Bridge</p>
        </div>`
      });

      console.log(`📧 Email sent: ${info.messageId}`);
      return `✅ Email sent successfully!`;

    } catch (error) {
      console.error('Email error:', error);
      if (error.code === 'EAUTH') {
        return '❌ Email authentication failed. Check credentials.';
      }
      if (error.code === 'ECONNECTION') {
        return '❌ Cannot connect to email server. Check settings.';
      }
      return '❌ Email error. Check logs.';
    }
  }

  /**
   * Send Discord notification via webhook
   */
  async cmdDiscord(fromNode, args) {
    // Check if either Discord webhook OR bot is enabled
    if (!this.discordEnabled && !this.discordBotEnabled) {
      return '💬 Discord is disabled. Enable webhook or bot in bridge configuration.';
    }

    // Parse message
    const message = args.join(' ').trim();
    if (!message) {
      return `💬 Usage: ${this.commandPrefix}discord [your message]`;
    }

    try {
      console.log(`💬 Discord request from node ${fromNode}: "${message}"`);

      // Get node info for sender identification
      const nodeName = this.getNodeName(fromNode) || `Node ${fromNode.toString(16)}`;

      let webhookSent = false;
      let botSent = false;

      // Send to Discord webhook if enabled
      if (this.discordEnabled && this.discordWebhook) {
        try {
          const response = await fetch(this.discordWebhook, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              username: this.discordUsername,
              avatar_url: this.discordAvatarUrl || undefined,
              embeds: [{
                title: '📡 Meshtastic Bridge Message',
                description: message,
                color: 5814783, // Blurple color
                fields: [
                  {
                    name: 'From',
                    value: `${nodeName} (\`${fromNode.toString(16)}\`)`,
                    inline: true
                  },
                  {
                    name: 'Time',
                    value: new Date().toLocaleString(),
                    inline: true
                  }
                ],
                footer: {
                  text: 'Sent via Meshtastic Bridge'
                },
                timestamp: new Date().toISOString()
              }]
            }),
            agent: this.httpsAgent
          });

          if (response.ok) {
            webhookSent = true;
            console.log(`💬 Discord webhook message sent`);
          } else {
            console.error(`Discord webhook API error: ${response.status}`);
          }
        } catch (error) {
          console.error('Discord webhook error:', error);
        }
      }

      // Send to Discord bot if enabled
      if (this.discordBotEnabled) {
        if (!this.discordBotToken) {
          console.log('💬 Discord bot enabled but no bot token configured');
        } else if (!this.discordChannelId) {
          console.log('💬 Discord bot enabled but no channel ID configured');
        } else if (!this.discordClient) {
          console.log('💬 Discord bot enabled but not connected. Check bot token and permissions.');
        } else {
          try {
            await this.sendDiscordBotMessage(`📡 **From ${nodeName}** (\`${fromNode.toString(16)}\`)\n${message}`);
            botSent = true;
            console.log(`💬 Discord bot message sent`);
          } catch (error) {
            console.error('Discord bot error:', error);
          }
        }
      }

      // Return appropriate response with better diagnostics
      if (webhookSent && botSent) {
        return `✅ Discord sent (webhook + bot)!`;
      } else if (webhookSent) {
        return `✅ Discord sent (webhook)!`;
      } else if (botSent) {
        return `✅ Discord sent (bot)!`;
      } else {
        // Provide helpful error message
        if (this.discordBotEnabled && !this.discordBotToken) {
          return '❌ Bot enabled but missing token. Configure in settings.';
        } else if (this.discordBotEnabled && !this.discordChannelId) {
          return '❌ Bot enabled but missing channel ID. Configure in settings.';
        } else if (this.discordBotEnabled && !this.discordClient) {
          return '❌ Bot not connected. Check token/permissions.';
        } else if (this.discordEnabled && !this.discordWebhook) {
          return '❌ Webhook enabled but URL missing. Configure in settings.';
        } else {
          return '❌ Discord send failed. Check configuration.';
        }
      }


    } catch (error) {
      console.error('Discord error:', error);
      if (error.code === 'ECONNREFUSED') {
        return '❌ Cannot reach Discord. Check internet connection.';
      }
      return '❌ Discord error. Check logs.';
    }
  }

  /**
   * Send notification to both email and Discord
   */
  async cmdNotify(fromNode, args) {
    // Check if at least one notification method is enabled
    if (!this.emailEnabled && !this.discordEnabled && !this.discordBotEnabled) {
      return '📣 No notification methods enabled. Enable email, Discord webhook, or Discord bot in bridge configuration.';
    }

    // Parse message
    const message = args.join(' ').trim();
    if (!message) {
      return `📣 Usage: ${this.commandPrefix}notify [your message]`;
    }

    const results = [];

    // Try email if enabled
    if (this.emailEnabled) {
      const emailResult = await this.cmdEmail(fromNode, args);
      results.push(emailResult.includes('✅') ? 'Email ✅' : 'Email ❌');
    }

    // Try Discord if webhook OR bot is enabled
    if (this.discordEnabled || this.discordBotEnabled) {
      const discordResult = await this.cmdDiscord(fromNode, args);
      results.push(discordResult.includes('✅') ? 'Discord ✅' : 'Discord ❌');
    }

    return `📣 Notification sent: ${results.join(', ')}`;
  }

  /**
   * Helper to get node name from node ID
   */
  getNodeName(nodeId) {
    // Look through all radios to find node info
    for (const [radioId, radio] of this.radios) {
      if (radio.device && radio.device.nodeDb) {
        const nodes = radio.device.nodeDb;
        for (const [id, node] of nodes) {
          if (id === nodeId && node.user) {
            return node.user.longName || node.user.shortName;
          }
        }
      }
    }
    return null;
  }

  /**
   * Get uptime as human-readable string
   */
  getUptimeString() {
    const uptimeMs = Date.now() - this.bridgeStartTime;
    const hours = Math.floor(uptimeMs / 3600000);
    const minutes = Math.floor((uptimeMs % 3600000) / 60000);
    const seconds = Math.floor((uptimeMs % 60000) / 1000);

    if (hours > 0) {
      return `${hours}h ${minutes}m`;
    } else if (minutes > 0) {
      return `${minutes}m ${seconds}s`;
    } else {
      return `${seconds}s`;
    }
  }

  /**
   * Get time ago as human-readable string
   */
  getTimeAgo(timestamp) {
    const now = new Date();
    const then = new Date(timestamp);
    const diffMs = now - then;
    const diffMins = Math.floor(diffMs / 60000);

    if (diffMins < 1) return 'just now';
    if (diffMins < 60) return `${diffMins}m ago`;

    const diffHours = Math.floor(diffMins / 60);
    if (diffHours < 24) return `${diffHours}h ago`;

    const diffDays = Math.floor(diffHours / 24);
    return `${diffDays}d ago`;
  }

  /**
   * Check if two channels have matching configuration (PSK only)
   * for secure bridging
   */
  channelsMatch(sourceChannel, targetChannel) {
    if (!sourceChannel || !targetChannel) {
      return false;
    }

    // Only PSK needs to match (this is the encryption key)
    // Name matching is no longer required
    // Handle both nested (settings.psk) and flat (psk) structures
    const sourcePsk = sourceChannel.settings?.psk || sourceChannel.psk || '';
    const targetPsk = targetChannel.settings?.psk || targetChannel.psk || '';
    return sourcePsk === targetPsk;
  }

  /**
   * Forward a message to all radios except the source
   * Behavior depends on this.enableSmartMatching flag
   */
  async forwardToOtherRadios(sourceRadioId, text, channel) {
    try {
      const otherRadios = Array.from(this.radios.entries()).filter(
        ([radioId]) => radioId !== sourceRadioId
      );

      if (otherRadios.length === 0) {
        console.log(`⚠️  No other radios to forward to`);
        return;
      }

      // ===== SIMPLE INDEX-BASED FORWARDING =====
      if (!this.enableSmartMatching) {
        // Determine target channel: use map if provided, otherwise same index
        const targetChannel = this.channelMap ? (this.channelMap[channel] ?? channel) : channel;

        console.log(`🔀 [INDEX MODE] Forwarding from channel ${channel} → channel ${targetChannel}`);

        const forwardPromises = otherRadios.map(async ([targetRadioId, radio]) => {
          try {
            await radio.protocol.sendMessage(text, targetChannel, { wantAck: true });
            console.log(`✅ Forwarded to ${targetRadioId} on channel ${targetChannel}`);
            return { radioId: targetRadioId, success: true };
          } catch (error) {
            console.error(`❌ Failed to forward to ${targetRadioId}:`, error.message);
            return { radioId: targetRadioId, success: false, error: error.message };
          }
        });

        const results = await Promise.allSettled(forwardPromises);
        const successCount = results.filter(r => r.status === 'fulfilled' && r.value.success).length;
        console.log(`📊 Forwarding complete: ${successCount}/${otherRadios.length} successful`);

        // Notify clients about successful forwarding for statistics
        if (successCount > 0) {
          this.broadcast({
            type: 'message-forwarded',
            count: successCount
          });
        }
        return;
      }

      // ===== SMART PSK/NAME MATCHING MODE =====
      const sourceRadio = this.radios.get(sourceRadioId);
      if (!sourceRadio) {
        console.error(`❌ Source radio ${sourceRadioId} not found`);
        return;
      }

      const sourceChannel = sourceRadio.channels?.get(channel);

      // If we don't have channel config yet, SKIP forwarding to prevent sending unencrypted
      // or to wrong channels. Smart matching requires PSK from channel config.
      if (!sourceChannel) {
        console.warn(`⚠️  Cannot forward: Channel ${channel} config not yet received from ${sourceRadioId}`);
        console.warn(`   Source radio has ${sourceRadio.channels?.size || 0} channel configs loaded`);
        if (sourceRadio.channels && sourceRadio.channels.size > 0) {
          const availableChannels = Array.from(sourceRadio.channels.keys());
          console.warn(`   Available channel indices: [${availableChannels.join(', ')}]`);
          console.warn(`   ⚠️  You tried to send on channel ${channel} but it doesn't exist!`);
        } else {
          console.warn(`   Smart matching requires channel PSK to route correctly.`);
          console.warn(`   Waiting for channel config... (radio may still be initializing)`);
        }
        return;
      }

      console.log(`🔀 [SMART MATCH] Forwarding from source channel ${channel}:`);
      console.log(`   Name: "${sourceChannel.settings?.name || sourceChannel.name || '(unnamed)'}"`);
      const psk = sourceChannel.settings?.psk || sourceChannel.psk || '';
      console.log(`   PSK: ${psk ? psk.substring(0, 16) + '...' : '(none)'}`);

      // Check if index-based encrypted forwarding is enabled
      if (this.forwardEncryptedByIndex) {
        console.log(`   [INDEX MODE OVERRIDE] Forward encrypted by index enabled - forwarding to channel ${channel} regardless of PSK`);
      } else {
        console.log(`   Searching for matching channel on other radios...`);
      }

      // Forward to each radio that has matching channel configuration
      const forwardPromises = otherRadios.map(async ([targetRadioId, radio]) => {
        try {
          // ===== CROSS-PROTOCOL BRIDGING =====
          // Check if source and target are different protocols
          const sourceProtocol = sourceRadio.protocolType;
          const targetProtocol = radio.protocol;

          // ===== CHANNEL INDEX FORWARDING MODE =====
          if (this.forwardEncryptedByIndex) {
            // Forward to same channel index regardless of PSK
            console.log(`  📍 [INDEX MODE] Forwarding to ${targetRadioId} on channel ${channel} (PSK-agnostic)`);

            // Check if target radio has this channel index
            if (!radio.channels || !radio.channels.has(channel)) {
              console.warn(`⚠️  Target radio ${targetRadioId} doesn't have channel ${channel}, skipping`);
              return { radioId: targetRadioId, success: false, reason: 'channel_not_found' };
            }

            await radio.protocol.sendMessage(text, channel, { wantAck: true });
            console.log(`✅ Forwarded to ${targetRadioId} on channel ${channel} (index-based)`);
            return { radioId: targetRadioId, success: true, targetChannel: channel, mode: 'index' };
          }

          // ===== MESHTASTIC CHANNEL FORWARDING =====
          // Search ALL channels on target radio for matching PSK
          let matchingChannelIndex = null;
          let matchingChannel = null;

          if (radio.channels) {
            console.log(`  🔍 Searching ${radio.channels.size} channels on ${targetRadioId} for match...`);
            for (const [idx, ch] of radio.channels.entries()) {
              // Handle both nested (settings.psk) and flat (psk) structures
              const sourcePsk = sourceChannel.settings?.psk || sourceChannel.psk || '';
              const targetPsk = ch.settings?.psk || ch.psk || '';
              const sourceName = sourceChannel.settings?.name || sourceChannel.name || '';
              const targetName = ch.settings?.name || ch.name || '';

              const pskMatch = sourcePsk === targetPsk;
              const nameMatch = sourceName === targetName;
              const pskPreview = targetPsk ? targetPsk.substring(0, 8) + '...' : '(none)';
              console.log(`    Channel ${idx}: "${targetName}" PSK:${pskPreview} | PSK match: ${pskMatch}, Name match: ${nameMatch}`);

              if (this.channelsMatch(sourceChannel, ch)) {
                console.log(`    ✅ MATCH FOUND on channel ${idx}`);
                matchingChannelIndex = idx;
                matchingChannel = ch;
                break;
              }
            }
          }

          if (matchingChannelIndex === null) {
            const sourcePsk = sourceChannel.settings?.psk || sourceChannel.psk || '';
            const sourceName = sourceChannel.settings?.name || sourceChannel.name || '';
            const pskPreview = sourcePsk ? sourcePsk.substring(0, 8) + '...' : '(none)';
            console.warn(`⚠️  Target radio ${targetRadioId} has no channel matching "${sourceName}" (PSK: ${pskPreview}), skipping`);
            console.warn(`    To forward this channel, configure it on ${targetRadioId} with same PSK`);
            console.warn(`    OR enable "Forward Encrypted By Index" to forward channel ${channel}→${channel} regardless of PSK`);
            return { radioId: targetRadioId, success: false, reason: 'no_matching_channel' };
          }

          // If the matching channel is on a DIFFERENT index, log it
          const sourceName = sourceChannel.settings?.name || sourceChannel.name || '';
          if (matchingChannelIndex !== channel) {
            console.log(`🔀 Cross-index forward: source channel ${channel} → target channel ${matchingChannelIndex} (both "${sourceName}")`);
          }

          // Send message directly (if radio isn't ready, it will fail gracefully)
          await targetProtocol.sendMessage(text, matchingChannelIndex, { wantAck: true });
          const matchName = matchingChannel.settings?.name || matchingChannel.name || '';
          console.log(`✅ Forwarded broadcast to ${targetRadioId} on channel ${matchingChannelIndex} ("${matchName}")`);
          return { radioId: targetRadioId, success: true, targetChannel: matchingChannelIndex };
        } catch (error) {
          console.error(`❌ Failed to forward to ${targetRadioId}:`, error.message);
          return { radioId: targetRadioId, success: false, error: error.message };
        }
      });

      const results = await Promise.allSettled(forwardPromises);
      const successCount = results.filter(r => r.status === 'fulfilled' && r.value.success).length;
      const skippedCount = results.filter(r =>
        r.status === 'fulfilled' && r.value.reason === 'no_matching_channel'
      ).length;

      console.log(`📊 Forwarding complete: ${successCount}/${otherRadios.length} successful`);
      if (skippedCount > 0) {
        console.log(`⚠️  ${skippedCount} radio(s) skipped - no matching channel configuration`);
      }

      // Notify clients about successful forwarding for statistics
      if (successCount > 0) {
        this.broadcast({
          type: 'message-forwarded',
          count: successCount
        });
      }
    } catch (error) {
      console.error('❌ Error in forwardToOtherRadios:', error);
    }
  }

  /**
   * Forward node info announcement to other radios
   * NOTE: This is a placeholder - full implementation requires sending raw NODEINFO packets
   * which the current Meshtastic library doesn't easily support
   */
  async forwardNodeInfoToOtherRadios(sourceRadioId, packet) {
    try {
      console.log(`📡 [NODE INFO FORWARD] Would forward node announcement from ${packet.data?.shortName || packet.from}`);
      console.log(`   ⚠️  Note: Full node info forwarding requires low-level protocol access`);
      console.log(`   Current limitation: Meshtastic library doesn't expose sendNodeInfo() method`);
      console.log(`   Nodes on the other mesh will NOT see this announcement (feature incomplete)`);

      // TODO: Implement actual node info forwarding when library supports it
      // For now, this is logged but not forwarded
      // Future enhancement: Use raw protocol buffer messages to forward NODEINFO_APP packets
    } catch (error) {
      console.error('❌ Error in forwardNodeInfoToOtherRadios:', error);
    }
  }

  /**
   * Send text message via a radio (protocol-agnostic)
   */
  /**
   * Alert webhook for an incoming text: a direct message to one of our radios, or "#sos".
   */
  maybeAlertForMessage(radioId, packet, text) {
    try {
      const ourNodeNums = new Set(Array.from(this.radios.values()).map(r => r.nodeNum).filter(Boolean));
      if (ourNodeNums.has(packet.from)) return; // our own radios

      if (/(^|\s)#sos\b/i.test(text)) {
        this.sendAlert('sos', packet.from, { text, channel: packet.channel, to: packet.to, radio: radioId });
        return;
      }

      const isCommand = this.commandsEnabled && text.trim().startsWith(this.commandPrefix);
      if (ourNodeNums.has(packet.to) && !isCommand) {
        this.sendAlert('direct_message', packet.from, { text, channel: packet.channel, to: packet.to, radio: radioId });
      }
    } catch (error) {
      console.error('⚠️  Alert check failed:', error.message);
    }
  }

  /** Send an alert (fire and forget) if the webhook is set up for this event. */
  sendAlert(event, fromNum, info = {}) {
    const from = typeof fromNum === 'number' ? `!${fromNum.toString(16).padStart(8, '0')}` : String(fromNum);
    if (!this.alerts.wants(event, from)) return;
    const node = this.store?.getNode(from);
    this.alerts.send(event, { ...info, from, fromName: node?.longName }).then(result => {
      if (result.ok) console.log(`🔔 ${event} alert sent for ${from}`);
      else console.error(`⚠️  ${event} alert for ${from} failed: ${result.error}`);
    });
  }

  /** Configured networked radios: bridge-config.json "tcpRadios" + BRIDGE_TCP_RADIOS, as tcp://host:port */
  getTcpRadios() {
    const fromEnv = (process.env.BRIDGE_TCP_RADIOS || '').split(',').map(s => s.trim()).filter(Boolean);
    return [...new Set([...fromEnv, ...this.tcpRadios].map(tcpRadioAddress).filter(Boolean))];
  }

  /**
   * #msg <shortname|!id> <text>: hold a message for a node and deliver it when the node is heard.
   */
  async cmdMsg(fromNode, commandText) {
    // Use the original text (the command parser lower-cases its arguments)
    const raw = commandText.substring(this.commandPrefix.length).trim().replace(/^msg\s*/i, '');
    const match = raw.match(/^(\S+)\s+([\s\S]+)$/);
    if (!match) return `✉️ Usage: ${this.commandPrefix}msg <shortname|!id> <text>`;
    const [, targetText, body] = match;
    const target = resolveTarget(this.store.getNodes(), targetText);
    if (target.error) return `❓ ${target.error}`;
    const ownNums = new Set(Array.from(this.radios.values()).map(r => r.nodeNum).filter(Boolean));
    if (ownNums.has(target.node.num)) return `❓ That's the bridge itself`;
    if (target.node.num === fromNode) return `❓ That's you`;

    const sender = this.store.getNode(nodeIdOf(fromNode));
    try {
      const item = this.mailbox.add({
        to: target.node.num,
        toName: target.node.longName || target.node.shortName,
        from: fromNode,
        fromName: sender?.shortName && sender.shortName !== '????' ? sender.shortName : nodeIdOf(fromNode),
        text: body.trim().slice(0, 160),
        source: 'mesh',
      });
      const waiting = this.mailbox.waitingFor(item.to).length;
      const heardRecently = target.node.lastHeard && Date.now() - new Date(target.node.lastHeard).getTime() < 15 * 60000;
      if (heardRecently) this.mailbox.onHeard(item.to);
      return heardRecently
        ? `✉️ Queued for ${item.toName}; delivering now. You'll get a DM when it's delivered.`
        : `✉️ Queued for ${item.toName} (${waiting} waiting). Delivered when they're next heard.`;
    } catch (error) {
      return `❌ ${error.message}`;
    }
  }

  /**
   * One direct message (wantAck: the recipient's radio acknowledges it; ours retries).
   * Throws when it isn't acknowledged. Used for store-and-forward deliveries and notices.
   */
  async sendDirectMessage(toNum, text) {
    const entry = Array.from(this.radios.entries()).find(([, r]) => r.status === 'connected' && r.protocol);
    if (!entry) throw new Error('No radio connected');
    const [id, radio] = entry;
    const truncated = this.truncateForMeshtastic(text);
    const sentMessage = {
      id: `sf-${Date.now()}-${Math.random().toString(36).substring(7)}`,
      timestamp: new Date(),
      radioId: id,
      protocol: radio.protocolType,
      from: radio.nodeInfo?.nodeId || id,
      to: toNum,
      channel: 0,
      portnum: 1,
      text: truncated,
      sent: true,
    };
    this.messageHistory.push(sentMessage);
    if (this.messageHistory.length > this.maxHistorySize) this.messageHistory.shift();
    this.store.scheduleSave();
    this.broadcast({ type: 'message', message: sentMessage });
    console.log(`✉️  Direct message to ${nodeIdOf(toNum)}: ${truncated}`);
    await radio.protocol.sendMessage(truncated, 0, { wantAck: true, destination: toNum });
  }

  /**
   * Broadcast one automatic weather alert. Throws an error with .retry when no radio is
   * connected yet, so the alert service keeps it for later.
   */
  async sendWeatherBroadcast(text, channel, radioId) {
    const radios = Array.from(this.radios.entries()).filter(([, r]) => r.status === 'connected' && r.protocol);
    const entry = (radioId && radios.find(([id]) => id === radioId)) || radios[0];
    if (!entry) {
      const error = new Error('No radio connected');
      error.retry = true;
      throw error;
    }
    const [id, radio] = entry;
    const truncated = this.truncateForMeshtastic(text);
    console.log(`🌩️  Weather alert broadcast on channel ${channel} via ${id}: ${truncated}`);

    // Show it in the message history like any message the bridge sends
    const sentMessage = {
      id: `wx-${Date.now()}-${Math.random().toString(36).substring(7)}`,
      timestamp: new Date(),
      radioId: id,
      protocol: radio.protocolType,
      from: radio.nodeInfo?.nodeId || id,
      to: 'broadcast',
      channel,
      portnum: 1,
      text: truncated,
      sent: true,
    };
    this.messageHistory.push(sentMessage);
    if (this.messageHistory.length > this.maxHistorySize) this.messageHistory.shift();
    this.store.scheduleSave();
    this.broadcast({ type: 'message', message: sentMessage });

    // wantAck: the radio retries until a neighbour rebroadcasts it
    await radio.protocol.sendMessage(truncated, channel, { wantAck: true });
    return 'confirmed by the mesh';
  }

  /**
   * Turn a destination from the dashboard into a Meshtastic node number.
   * Accepts a number, "!a1b2c3d4" or a decimal string; anything else means broadcast.
   */
  parseDestination(destination) {
    if (destination === undefined || destination === null || destination === '' || destination === 'broadcast') return null;
    if (typeof destination === 'number' && Number.isInteger(destination) && destination > 0) {
      return destination === 0xFFFFFFFF ? null : destination;
    }
    if (typeof destination === 'string') {
      const n = destination.startsWith('!') ? parseInt(destination.slice(1), 16) : parseInt(destination, 10);
      if (Number.isInteger(n) && n > 0 && n !== 0xFFFFFFFF) return n;
    }
    return null;
  }

  async sendText(ws, radioId, text, channel = 0, destination = null) {
    try {
      // Direct message to one node, or broadcast on the channel
      const toNode = this.parseDestination(destination);

      const radio = this.radios.get(radioId);
      if (!radio) {
        ws.send(JSON.stringify({
          type: 'error',
          error: `Radio ${radioId} not found`
        }));
        return;
      }

      // Truncate text to fit within Meshtastic's byte limit
      const truncatedText = this.truncateForMeshtastic(text);

      console.log(`📤 Sending text via ${radioId} (${radio.protocolType}): "${truncatedText}" on channel ${channel}` +
        (toNode ? ` to !${toNode.toString(16).padStart(8, '0')} (direct message)` : ''));

      // Create a message record for the sent message IMMEDIATELY (before waiting for send to complete)
      const sentMessage = {
        id: `msg-sent-${Date.now()}-${Math.random().toString(36).substring(7)}`,
        timestamp: new Date(), // Use Date object to match received messages
        radioId: radioId,
        protocol: radio.protocolType,
        from: radio.nodeInfo?.nodeId || radioId,
        to: toNode ?? 'broadcast',
        channel: channel,
        portnum: 1,
        text: truncatedText,
        sent: true, // Mark as sent (not received)
      };

      // Keep it in the history too, so other and later clients see what was sent
      this.messageHistory.push(sentMessage);
      if (this.messageHistory.length > this.maxHistorySize) {
        this.messageHistory.shift();
      }
      this.store.scheduleSave();

      // Broadcast the sent message to all clients so it appears in message log immediately
      this.broadcast({
        type: 'message',
        message: sentMessage
      });

      // Send using the protocol handler (fire and forget - don't wait for completion)
      // The Meshtastic library's sendText may hang waiting for ACK even with wantAck:false
      // Direct messages ask for an ACK (the radio retries until the node confirms)
      // wantAck also on broadcasts: the radio retries until a neighbour rebroadcasts it, and confirms
      radio.protocol.sendMessage(truncatedText, channel, { wantAck: true, destination: toNode ?? undefined }).then(() => {
        console.log(`✅ Text sent successfully on channel ${channel}`);

        // Increment sent message counter
        radio.messagesSent = (radio.messagesSent || 0) + 1;

        // Broadcast updated radio stats
        this.broadcast({
          type: 'radio-updated',
          radio: this.getRadioInfo(radioId)
        });

        ws.send(JSON.stringify({
          type: 'send-success',
          radioId: radioId
        }));
      }).catch((error) => {
        console.error('❌ Send completion error:', error);
        // A direct message that didn't get through: hold it for store-and-forward if wanted
        if (toNode && this.mailbox.config.enabled && this.mailbox.config.holdFailedDMs) {
          try {
            const node = this.store.getNodes().find(n => n.num === toNode);
            this.mailbox.add({
              to: toNode,
              toName: node?.longName || nodeIdOf(toNode),
              from: 'dashboard',
              fromName: radio.nodeInfo?.longName || 'Dashboard',
              text: truncatedText,
              source: 'held-dm',
            });
            console.log(`✉️  DM to ${nodeIdOf(toNode)} not delivered; held for store-and-forward`);
          } catch (holdError) {
            console.error(`❌ Could not hold the DM: ${holdError.message}`);
          }
        }
      });

    } catch (error) {
      console.error('❌ Send failed:', error);

      // Extract meaningful error message
      let errorMsg = 'Unknown error';
      if (error instanceof Error) {
        errorMsg = error.message;
      } else if (typeof error === 'object' && error !== null) {
        // Try to get a meaningful message from the error object
        errorMsg = error.message || error.error || JSON.stringify(error);
      } else {
        errorMsg = String(error);
      }

      ws.send(JSON.stringify({
        type: 'error',
        error: `Send failed: ${errorMsg}`
      }));
    }
  }

  // Message queue system removed - messages fail immediately if radio is unavailable

  /**
   * Disconnect a radio (protocol-agnostic)
   */
  async disconnectRadio(ws, radioId) {
    try {
      const radio = this.radios.get(radioId);
      if (!radio) {
        ws.send(JSON.stringify({
          type: 'error',
          error: `Radio ${radioId} not found`
        }));
        return;
      }

      console.log(`📻 Disconnecting radio ${radioId} (${radio.protocolType})...`);

      // Disconnect using protocol handler
      if (radio.protocol) {
        await radio.protocol.disconnect();
      }

      this.radios.delete(radioId);

      // Clear any queued messages for this radio
      if (this.messageQueues.has(radioId)) {
        const queueLength = this.messageQueues.get(radioId).length;
        if (queueLength > 0) {
          console.log(`🗑️  Clearing ${queueLength} queued message(s) for disconnected radio`);
        }
        this.messageQueues.delete(radioId);
      }

      console.log(`✅ Disconnected radio ${radioId}`);

      this.broadcast({
        type: 'radio-disconnected',
        radioId: radioId
      });

    } catch (error) {
      console.error('❌ Disconnect error:', error);
      ws.send(JSON.stringify({
        type: 'error',
        error: `Disconnect failed: ${error.message}`
      }));
    }
  }

  /**
   * Sync radio device time with computer time
   */
  async syncRadioTime(ws, radioId) {
    try {
      const radio = this.radios.get(radioId);
      if (!radio) {
        ws.send(JSON.stringify({
          type: 'error',
          error: `Radio ${radioId} not found`
        }));
        return;
      }

      console.log(`⏰ Syncing time for radio ${radioId} (${radio.protocolType})...`);

      // Sync time using protocol handler
      if (radio.protocol && typeof radio.protocol.syncDeviceTime === 'function') {
        const success = await radio.protocol.syncDeviceTime();

        if (success) {
          console.log(`✅ Time sync sent to radio ${radioId}`);

          ws.send(JSON.stringify({
            type: 'sync-time-success',
            radioId: radioId,
            message: 'Time sync command sent successfully.'
          }));
        } else {
          throw new Error('Time sync failed');
        }

      } else {
        throw new Error('Time sync not supported for this radio type');
      }

    } catch (error) {
      console.error('❌ Sync time error:', error);
      ws.send(JSON.stringify({
        type: 'error',
        error: `Sync time failed: ${error.message}`
      }));
    }
  }

  /**
   * Reboot a radio device
   */
  async rebootRadio(ws, radioId) {
    try {
      const radio = this.radios.get(radioId);
      if (!radio) {
        ws.send(JSON.stringify({
          type: 'error',
          error: `Radio ${radioId} not found`
        }));
        return;
      }

      console.log(`🔄 Rebooting radio ${radioId} (${radio.protocolType})...`);

      // Reboot using protocol handler
      if (radio.protocol && typeof radio.protocol.rebootRadio === 'function') {
        await radio.protocol.rebootRadio();

        console.log(`✅ Reboot command sent to radio ${radioId}`);

        ws.send(JSON.stringify({
          type: 'reboot-success',
          radioId: radioId,
          message: 'Reboot command sent. Radio will restart shortly.'
        }));

        // Broadcast to all clients that radio is rebooting
        this.broadcast({
          type: 'radio-rebooting',
          radioId: radioId
        });

        // The radio will disconnect automatically after reboot
        // Client should attempt to reconnect after a few seconds

      } else {
        throw new Error('Reboot not supported for this radio type');
      }

    } catch (error) {
      console.error('❌ Reboot error:', error);
      ws.send(JSON.stringify({
        type: 'error',
        error: `Reboot failed: ${error.message}`
      }));
    }
  }

  /**
   * Get channel configuration from a radio
   */
  async getChannel(ws, radioId, channelIndex) {
    try {
      const radio = this.radios.get(radioId);
      if (!radio) {
        ws.send(JSON.stringify({
          type: 'error',
          error: `Radio ${radioId} not found`
        }));
        return;
      }

      // First check if we already have this channel cached from initial connection
      // This avoids overwhelming the radio with repeated requests
      if (radio.channels && radio.channels.has(channelIndex)) {
        const cachedChannel = radio.channels.get(channelIndex);
        console.log(`📻 Returning cached channel ${channelIndex} for radio ${radioId}`);

        ws.send(JSON.stringify({
          type: 'get-channel-success',
          radioId: radioId,
          channelIndex: channelIndex,
          channel: cachedChannel,
          cached: true,
          message: 'Channel data from cache (loaded during initial connection).'
        }));
        return;
      }

      console.log(`📻 Requesting channel ${channelIndex} from radio ${radioId}...`);

      // Channel not cached, request from radio with rate limiting
      // Initialize rate limiter for this radio if not exists
      if (!radio.channelRequestLimiter) {
        radio.channelRequestLimiter = { queue: [], processing: false };
      }

      // Add request to queue
      radio.channelRequestLimiter.queue.push({ ws, channelIndex });

      // Process queue with delays to avoid overwhelming radio
      if (!radio.channelRequestLimiter.processing) {
        radio.channelRequestLimiter.processing = true;

        while (radio.channelRequestLimiter.queue.length > 0) {
          const request = radio.channelRequestLimiter.queue.shift();

          try {
            if (radio.protocol && typeof radio.protocol.getChannel === 'function') {
              await radio.protocol.getChannel(request.channelIndex);
              console.log(`✅ Channel ${request.channelIndex} request sent to radio ${radioId}`);

              request.ws.send(JSON.stringify({
                type: 'get-channel-success',
                radioId: radioId,
                channelIndex: request.channelIndex,
                message: 'Channel request sent. Response will arrive via channel-update event.'
              }));
            }
          } catch (err) {
            console.error(`❌ Failed to request channel ${request.channelIndex}:`, err);
            request.ws.send(JSON.stringify({
              type: 'error',
              error: `Get channel ${request.channelIndex} failed: ${err.message}`
            }));
          }

          // Wait 500ms between requests to avoid overwhelming radio
          if (radio.channelRequestLimiter.queue.length > 0) {
            await new Promise(resolve => setTimeout(resolve, 500));
          }
        }

        radio.channelRequestLimiter.processing = false;
      }

    } catch (error) {
      console.error('❌ Get channel error:', error);
      ws.send(JSON.stringify({
        type: 'error',
        error: `Get channel failed: ${error.message}`
      }));
    }
  }

  /**
   * Set channel configuration on a radio
   */
  async setChannel(ws, radioId, channelConfig) {
    try {
      const radio = this.radios.get(radioId);
      if (!radio) {
        ws.send(JSON.stringify({
          type: 'error',
          error: `Radio ${radioId} not found`
        }));
        return;
      }

      console.log(`📻 Setting channel configuration on radio ${radioId}...`);
      console.log(`📦 Channel config:`, JSON.stringify(channelConfig, null, 2));

      // Set channel using protocol handler
      if (radio.protocol && typeof radio.protocol.setChannel === 'function') {
        await radio.protocol.setChannel(channelConfig);

        console.log(`✅ Channel configuration sent to radio ${radioId}`);

        ws.send(JSON.stringify({
          type: 'set-channel-success',
          radioId: radioId,
          message: 'Channel configuration sent successfully.'
        }));

        // Broadcast to all clients that channel was updated
        this.broadcast({
          type: 'channel-configuration-updated',
          radioId: radioId
        });

      } else {
        throw new Error('Channel configuration not supported for this radio type');
      }

    } catch (error) {
      console.error('❌ Set channel error:', error);
      ws.send(JSON.stringify({
        type: 'error',
        error: `Set channel failed: ${error.message}`
      }));
    }
  }

  /**
   * Get radio configuration
   */
  async getRadioConfig(ws, radioId, configType) {
    try {
      const radio = this.radios.get(radioId);
      if (!radio) {
        ws.send(JSON.stringify({
          type: 'error',
          error: `Radio ${radioId} not found`
        }));
        return;
      }

      console.log(`📻 Getting ${configType} configuration from radio ${radioId}...`);

      // Get config using protocol handler
      if (radio.protocol && typeof radio.protocol.getConfig === 'function') {
        await radio.protocol.getConfig(configType);

        console.log(`✅ Config request sent to radio ${radioId}`);

        ws.send(JSON.stringify({
          type: 'get-config-success',
          radioId: radioId,
          configType: configType,
          message: 'Configuration request sent. Response will arrive separately.'
        }));

      } else {
        throw new Error('Configuration retrieval not supported for this radio type');
      }

    } catch (error) {
      console.error('❌ Get config error:', error);
      ws.send(JSON.stringify({
        type: 'error',
        error: `Get config failed: ${error.message}`
      }));
    }
  }

  /**
   * Set radio configuration
   */
  async setRadioConfig(ws, radioId, configType, config) {
    try {
      const radio = this.radios.get(radioId);
      if (!radio) {
        ws.send(JSON.stringify({
          type: 'error',
          error: `Radio ${radioId} not found`
        }));
        return;
      }

      console.log(`📻 Setting ${configType} configuration on radio ${radioId}...`);
      console.log(`📦 Config data:`, JSON.stringify(config, null, 2));

      // Set config using protocol handler
      if (radio.protocol && typeof radio.protocol.setConfig === 'function') {
        await radio.protocol.setConfig(configType, config);

        console.log(`✅ Configuration sent to radio ${radioId}`);

        ws.send(JSON.stringify({
          type: 'set-config-success',
          radioId: radioId,
          configType: configType,
          message: 'Configuration sent successfully.'
        }));

        // Broadcast to all clients that config was updated
        this.broadcast({
          type: 'radio-configuration-updated',
          radioId: radioId,
          configType: configType
        });

      } else {
        throw new Error('Configuration setting not supported for this radio type');
      }

    } catch (error) {
      console.error('❌ Set config error:', error);
      ws.send(JSON.stringify({
        type: 'error',
        error: `Set config failed: ${error.message}`
      }));
    }
  }

  /**
   * Set radio owner information (user settings)
   */
  async setRadioOwner(ws, radioId, owner) {
    try {
      const radio = this.radios.get(radioId);
      if (!radio) {
        ws.send(JSON.stringify({
          type: 'error',
          error: `Radio ${radioId} not found`
        }));
        return;
      }

      console.log(`👤 Setting owner information on radio ${radioId}...`);
      console.log(`📦 Owner data:`, JSON.stringify(owner, null, 2));

      // Set owner using protocol handler
      if (radio.protocol && typeof radio.protocol.setOwner === 'function') {
        await radio.protocol.setOwner(owner);

        console.log(`✅ Owner information sent to radio ${radioId}`);

        ws.send(JSON.stringify({
          type: 'set-owner-success',
          radioId: radioId,
          message: 'Owner information sent successfully.'
        }));

        // Broadcast to all clients that owner was updated
        this.broadcast({
          type: 'radio-owner-updated',
          radioId: radioId
        });

      } else {
        throw new Error('Owner setting not supported for this radio type');
      }

    } catch (error) {
      console.error('❌ Set owner error:', error);
      ws.send(JSON.stringify({
        type: 'error',
        error: `Set owner failed: ${error.message}`
      }));
    }
  }

  /**
   * AI Management: Get current AI configuration
   */
  async aiGetConfig(ws) {
    ws.send(JSON.stringify({
      type: 'ai-config',
      config: {
        enabled: this.aiEnabled,
        model: this.aiModel,
        endpoint: this.aiEndpoint,
        maxTokens: this.aiMaxTokens,
        rateLimit: this.aiRateLimit,
        timeout: this.aiTimeout
      }
    }));
  }

  /**
   * AI Management: Enable/disable AI assistant
   */
  async aiSetEnabled(ws, enabled) {
    try {
      this.aiEnabled = enabled;
      console.log(`🤖 AI assistant ${enabled ? 'enabled' : 'disabled'}`);
      if (enabled) this.warmAIModel();

      // Save configuration to persist across restarts
      this.saveConfig();

      ws.send(JSON.stringify({
        type: 'ai-set-enabled-success',
        enabled: this.aiEnabled
      }));

      // Broadcast to all clients
      this.broadcast({
        type: 'ai-config-changed',
        config: { enabled: this.aiEnabled }
      });
    } catch (error) {
      console.error('❌ AI set enabled error:', error);
      ws.send(JSON.stringify({
        type: 'error',
        error: `Failed to set AI enabled: ${error.message}`
      }));
    }
  }

  /**
   * Check if Ollama is available and auto-start AI if enabled
   */
  async checkOllamaAndAutoStart() {
    try {
      // Check if Ollama is running and has the configured model
      const response = await fetch(`${this.aiEndpoint}/api/tags`, {
        signal: AbortSignal.timeout(5000), // 5 second timeout
        agent: this.httpsAgent
      });

      if (!response.ok) {
        // Leave aiEnabled as configured: Ollama may still be starting (e.g. right after a reboot).
        // #ai answers "AI offline" until it is up; nothing is written to the config.
        console.warn('⚠️  Ollama not responding yet; #ai will answer once it is up');
        return;
      }

      const data = await response.json();
      const models = data.models || [];
      const hasModel = models.some(m => m.name === this.aiModel);

      if (!hasModel) {
        console.warn(`⚠️  Ollama model "${this.aiModel}" not found, AI assistant disabled`);
        console.warn(`   Available models: ${models.map(m => m.name).join(', ')}`);
        return;
      }

      console.log(`✅ AI assistant auto-started with model: ${this.aiModel}`);
      console.log(`   Ollama endpoint: ${this.aiEndpoint}`);
      this.warmAIModel();
    } catch (error) {
      if (error.cause?.code === 'ECONNREFUSED' || error.name === 'AbortError' || error.name === 'TimeoutError') {
        console.warn('⚠️  Ollama not available yet; #ai will answer once it is up');
      } else {
        console.error('❌ Error checking Ollama:', error.message);
      }
      // Keep aiEnabled as configured (see above); do not save a disabled state.
    }
  }

  /**
   * Load the AI model into Ollama ahead of the first question, so #ai doesn't pay the cold-load time.
   */
  async warmAIModel() {
    try {
      const response = await fetch(`${this.aiEndpoint}/api/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: this.aiModel, keep_alive: this.aiKeepAlive }),
        signal: AbortSignal.timeout(120000),
        agent: this.httpsAgent
      });
      console.log(response.ok ? `🤖 AI model ${this.aiModel} loaded and kept warm (${this.aiKeepAlive})` : `⚠️  AI warm-up got HTTP ${response.status}`);
    } catch (error) {
      console.warn(`⚠️  AI warm-up failed: ${error.message}`);
    }
  }

  /**
   * AI Management: List available models from Ollama
   */
  async aiListModels(ws) {
    try {
      const response = await fetch(`${this.aiEndpoint}/api/tags`, {
        agent: this.httpsAgent
      });

      if (!response.ok) {
        throw new Error('Ollama not responding');
      }

      const data = await response.json();

      ws.send(JSON.stringify({
        type: 'ai-models',
        models: data.models || []
      }));
    } catch (error) {
      // Only log error if it's not just Ollama not running
      if (error.cause?.code !== 'ECONNREFUSED') {
        console.error('❌ AI list models error:', error);
      }

      ws.send(JSON.stringify({
        type: 'ai-models',
        models: [] // Return empty list if Ollama not available
      }));
    }
  }

  /**
   * AI Management: Set active model
   */
  async aiSetModel(ws, model) {
    try {
      // Verify model exists
      const response = await fetch(`${this.aiEndpoint}/api/tags`, {
        agent: this.httpsAgent
      });
      const data = await response.json();
      const modelExists = data.models.some(m => m.name === model);

      if (!modelExists) {
        ws.send(JSON.stringify({
          type: 'error',
          error: `Model ${model} not installed. Pull it first.`
        }));
        return;
      }

      this.aiModel = model;
      console.log(`🤖 AI model changed to: ${model}`);
      this.saveConfig();
      if (this.aiEnabled) this.warmAIModel();

      ws.send(JSON.stringify({
        type: 'ai-set-model-success',
        model: this.aiModel
      }));

      // Broadcast to all clients
      this.broadcast({
        type: 'ai-config-changed',
        config: { model: this.aiModel }
      });
    } catch (error) {
      console.error('❌ AI set model error:', error);
      ws.send(JSON.stringify({
        type: 'error',
        error: `Failed to set model: ${error.message}`
      }));
    }
  }

  /**
   * AI Management: Pull (download/install) a model
   */
  async aiPullModel(ws, model) {
    try {
      console.log(`🤖 Pulling model: ${model} (this may take a while...)`);

      // Send initial acknowledgment
      ws.send(JSON.stringify({
        type: 'ai-pull-started',
        model: model
      }));

      // Pull model (streaming response)
      const response = await fetch(`${this.aiEndpoint}/api/pull`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: model }),
        agent: this.httpsAgent
      });

      if (!response.ok) {
        throw new Error(`Pull failed: ${response.statusText}`);
      }

      // Stream progress updates
      const reader = response.body.getReader();
      const decoder = new TextDecoder();

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        const chunk = decoder.decode(value);
        const lines = chunk.split('\n').filter(l => l.trim());

        for (const line of lines) {
          try {
            const progress = JSON.parse(line);
            ws.send(JSON.stringify({
              type: 'ai-pull-progress',
              model: model,
              status: progress.status,
              completed: progress.completed,
              total: progress.total
            }));
          } catch (e) {
            // Ignore JSON parse errors
          }
        }
      }

      console.log(`✅ Model ${model} pulled successfully`);
      ws.send(JSON.stringify({
        type: 'ai-pull-complete',
        model: model
      }));

    } catch (error) {
      console.error('❌ AI pull model error:', error);
      ws.send(JSON.stringify({
        type: 'error',
        error: `Failed to pull model: ${error.message}`
      }));
    }
  }

  /**
   * AI Management: Check if Ollama is running and responsive
   */
  async aiCheckStatus(ws) {
    try {
      const response = await fetch(`${this.aiEndpoint}/api/tags`, {
        signal: AbortSignal.timeout(5000),
        agent: this.httpsAgent
      });

      const running = response.ok;
      let version = null;

      if (running) {
        try {
          const versionResponse = await fetch(`${this.aiEndpoint}/api/version`, {
            agent: this.httpsAgent
          });
          const versionData = await versionResponse.json();
          version = versionData.version;
        } catch (e) {
          // Ignore version errors
        }
      }

      ws.send(JSON.stringify({
        type: 'ai-status',
        status: {
          available: running,
          version: version
        }
      }));
    } catch (error) {
      ws.send(JSON.stringify({
        type: 'ai-status',
        status: {
          available: false,
          error: error.message
        }
      }));
    }
  }

  /**
   * Get communication configuration
   */
  async commGetConfig(ws) {
    try {
      ws.send(JSON.stringify({
        type: 'comm-config',
        config: {
          email: {
            enabled: this.emailEnabled,
            host: this.emailHost,
            port: this.emailPort,
            secure: this.emailSecure,
            user: this.emailUser,
            from: this.emailFrom,
            to: this.emailTo,
            subjectPrefix: this.emailSubjectPrefix
          },
          discord: {
            enabled: this.discordEnabled,
            webhook: this.discordWebhook ? '(configured)' : '', // Don't send full webhook URL
            username: this.discordUsername,
            avatarUrl: this.discordAvatarUrl,
            botEnabled: this.discordBotEnabled,
            botToken: this.discordBotToken ? '(configured)' : '', // Don't send full bot token
            channelId: this.discordChannelId,
            sendEmergency: this.discordSendEmergency
          }
        }
      }));
    } catch (error) {
      ws.send(JSON.stringify({
        type: 'error',
        error: `Failed to get communication config: ${error.message}`
      }));
    }
  }

  /**
   * Set email configuration
   */
  async commSetEmail(ws, config) {
    try {
      this.emailEnabled = config.enabled;
      this.emailHost = config.host || '';
      this.emailPort = config.port || 587;
      this.emailSecure = config.secure || false;
      this.emailUser = config.user || '';
      if (config.password) {
        this.emailPassword = config.password;
      }
      this.emailFrom = config.from || '';
      this.emailTo = config.to || '';
      this.emailSubjectPrefix = config.subjectPrefix || '[Meshtastic]';

      // Broadcast updated config to all clients
      this.broadcast({
        type: 'comm-config-changed',
        config: {
          email: {
            enabled: this.emailEnabled,
            host: this.emailHost,
            port: this.emailPort,
            secure: this.emailSecure,
            user: this.emailUser,
            from: this.emailFrom,
            to: this.emailTo,
            subjectPrefix: this.emailSubjectPrefix
          }
        }
      });

      ws.send(JSON.stringify({
        type: 'comm-email-updated',
        success: true
      }));

      console.log(`📧 Email configuration updated: ${this.emailEnabled ? 'enabled' : 'disabled'}`);

      // Save configuration to persist settings
      this.saveConfig();
    } catch (error) {
      ws.send(JSON.stringify({
        type: 'error',
        error: `Failed to update email config: ${error.message}`
      }));
    }
  }

  /**
   * Set Discord configuration
   */
  async commSetDiscord(ws, config) {
    try {
      this.discordEnabled = config.enabled;
      // Only update webhook if it's not the masked placeholder
      if (config.webhook && config.webhook !== '(configured)') {
        this.discordWebhook = config.webhook;
      }
      this.discordUsername = config.username || 'Meshtastic Bridge';
      this.discordAvatarUrl = config.avatarUrl || '';

      // Handle Discord bot configuration
      if (config.botEnabled !== undefined) this.discordBotEnabled = config.botEnabled;

      // Only update bot token if a new one is provided (not empty or placeholder)
      if (config.botToken && config.botToken !== '(configured)' && config.botToken.trim() !== '') {
        console.log(`🔑 Updating Discord bot token (${config.botToken.substring(0, 10)}...)`);
        this.discordBotToken = config.botToken;
      } else if (config.botToken === '') {
        console.log(`🔑 Empty bot token received, keeping existing token (${this.discordBotToken ? 'SET' : 'NOT SET'})`);
      }

      if (config.channelId !== undefined && config.channelId !== '') {
        console.log(`📺 Updating Discord channel ID: ${config.channelId}`);
        this.discordChannelId = config.channelId;
      }

      if (config.sendEmergency !== undefined) this.discordSendEmergency = config.sendEmergency;

      // Connect or disconnect bot based on settings
      console.log(`🤖 Discord bot config check: enabled=${this.discordBotEnabled}, hasToken=${!!this.discordBotToken}, hasChannelId=${!!this.discordChannelId}`);

      if (this.discordBotEnabled && this.discordBotToken && this.discordChannelId) {
        await this.connectDiscordBot();
      } else if (this.discordClient) {
        this.disconnectDiscordBot();
      }

      // Broadcast updated config to all clients
      this.broadcast({
        type: 'comm-config-changed',
        config: {
          discord: {
            enabled: this.discordEnabled,
            webhook: this.discordWebhook ? '(configured)' : '',
            username: this.discordUsername,
            avatarUrl: this.discordAvatarUrl,
            botEnabled: this.discordBotEnabled,
            botToken: this.discordBotToken ? '(configured)' : '',
            channelId: this.discordChannelId,
            sendEmergency: this.discordSendEmergency
          }
        }
      });

      ws.send(JSON.stringify({
        type: 'comm-discord-updated',
        success: true
      }));

      console.log(`💬 Discord configuration updated: ${this.discordEnabled ? 'enabled' : 'disabled'}`);

      // Save configuration to persist settings
      this.saveConfig();
    } catch (error) {
      ws.send(JSON.stringify({
        type: 'error',
        error: `Failed to update Discord config: ${error.message}`
      }));
    }
  }

  /**
   * Test email configuration
   */
  async commTestEmail(ws) {
    try {
      if (!this.emailHost || !this.emailUser || !this.emailTo) {
        ws.send(JSON.stringify({
          type: 'comm-test-result',
          service: 'email',
          success: false,
          error: 'Email not configured. Please set host, user, and recipient.'
        }));
        return;
      }

      const transporter = nodemailer.createTransport({
        host: this.emailHost,
        port: this.emailPort,
        secure: this.emailSecure,
        auth: {
          user: this.emailUser,
          pass: this.emailPassword
        }
      });

      await transporter.sendMail({
        from: this.emailFrom || this.emailUser,
        to: this.emailTo,
        subject: `${this.emailSubjectPrefix} Test Email`,
        text: 'This is a test email from your Meshtastic Bridge.\n\nIf you received this, your email configuration is working correctly!',
        html: '<div style="font-family: Arial, sans-serif;"><h2 style="color: #4F46E5;">Test Email</h2><p>This is a test email from your Meshtastic Bridge.</p><p>If you received this, your email configuration is working correctly!</p></div>'
      });

      ws.send(JSON.stringify({
        type: 'comm-test-result',
        service: 'email',
        success: true
      }));

      console.log('📧 Test email sent successfully');
    } catch (error) {
      console.error('Email test error:', error);
      ws.send(JSON.stringify({
        type: 'comm-test-result',
        service: 'email',
        success: false,
        error: error.message
      }));
    }
  }

  /**
   * Test Discord configuration
   */
  async commTestDiscord(ws) {
    try {
      if (!this.discordWebhook) {
        ws.send(JSON.stringify({
          type: 'comm-test-result',
          service: 'discord',
          success: false,
          error: 'Discord webhook not configured. Please set webhook URL.'
        }));
        return;
      }

      const response = await fetch(this.discordWebhook, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: this.discordUsername,
          avatar_url: this.discordAvatarUrl || undefined,
          embeds: [{
            title: '✅ Test Message',
            description: 'This is a test message from your Meshtastic Bridge.\n\nIf you can see this, your Discord configuration is working correctly!',
            color: 5814783,
            footer: {
              text: 'Meshtastic Bridge'
            },
            timestamp: new Date().toISOString()
          }]
        }),
        agent: this.httpsAgent
      });

      if (!response.ok) {
        throw new Error(`Discord API error: ${response.status}`);
      }

      ws.send(JSON.stringify({
        type: 'comm-test-result',
        service: 'discord',
        success: true
      }));

      console.log('💬 Test Discord message sent successfully');
    } catch (error) {
      console.error('Discord test error:', error);
      ws.send(JSON.stringify({
        type: 'comm-test-result',
        service: 'discord',
        success: false,
        error: error.message
      }));
    }
  }

  /**
   * Connect to MQTT broker
   */
  async connectMQTT() {
    if (!this.mqttEnabled || !this.mqttBrokerUrl) {
      console.log('MQTT not enabled or broker URL not configured');
      return;
    }

    if (this.mqttClient) {
      console.log('MQTT client already connected');
      return;
    }

    try {
      console.log(`🌐 Connecting to MQTT broker: ${this.mqttBrokerUrl}`);

      const options = {
        clientId: this.mqttClientId,
        clean: true,
        reconnectPeriod: 5000,
      };

      // Add credentials if provided
      if (this.mqttUsername) {
        options.username = this.mqttUsername;
      }
      if (this.mqttPassword) {
        options.password = this.mqttPassword;
      }

      this.mqttClient = mqtt.connect(this.mqttBrokerUrl, options);

      this.mqttClient.on('connect', () => {
        console.log('✅ Connected to MQTT broker');

        // Subscribe to incoming messages topic
        const incomingTopic = `${this.mqttTopicPrefix}/+/rx`;
        this.mqttClient.subscribe(incomingTopic, { qos: this.mqttQos }, (err) => {
          if (err) {
            console.error('❌ Failed to subscribe to MQTT topic:', err);
          } else {
            console.log(`📥 Subscribed to MQTT topic: ${incomingTopic}`);
          }
        });

        // Broadcast MQTT status to clients
        this.broadcast({
          type: 'mqtt-status',
          connected: true,
          broker: this.mqttBrokerUrl
        });
      });

      this.mqttClient.on('message', (topic, message) => {
        this.handleMQTTMessage(topic, message);
      });

      this.mqttClient.on('error', (error) => {
        console.error('❌ MQTT error:', error);
        this.broadcast({
          type: 'mqtt-error',
          error: error.message
        });
      });

      this.mqttClient.on('close', () => {
        console.log('📡 MQTT connection closed');
        this.broadcast({
          type: 'mqtt-status',
          connected: false
        });
      });

      this.mqttClient.on('reconnect', () => {
        console.log('🔄 Reconnecting to MQTT broker...');
      });

    } catch (error) {
      console.error('❌ Failed to connect to MQTT broker:', error);
      this.mqttClient = null;
    }
  }

  /**
   * Disconnect from MQTT broker
   */
  async disconnectMQTT() {
    if (this.mqttClient) {
      console.log('📡 Disconnecting from MQTT broker...');
      this.mqttClient.end();
      this.mqttClient = null;
      console.log('✅ Disconnected from MQTT broker');
    }
  }

  /**
   * Publish message to MQTT
   */
  async publishToMQTT(channelIndex, message) {
    if (!this.mqttClient || !this.mqttClient.connected) {
      console.log('⚠️  MQTT not connected, skipping publish');
      return;
    }

    try {
      const topic = `${this.mqttTopicPrefix}/channel${channelIndex}/tx`;
      const payload = JSON.stringify({
        timestamp: new Date().toISOString(),
        channel: channelIndex,
        from: message.from,
        text: message.text,
        rssi: message.rssi,
        snr: message.snr
      });

      this.mqttClient.publish(topic, payload, {
        qos: this.mqttQos,
        retain: this.mqttRetain
      }, (err) => {
        if (err) {
          console.error('❌ Failed to publish to MQTT:', err);
        } else {
          console.log(`📤 Published to MQTT topic: ${topic}`);
        }
      });
    } catch (error) {
      console.error('❌ Error publishing to MQTT:', error);
    }
  }

  /**
   * Handle incoming MQTT messages
   */
  async handleMQTTMessage(topic, messageBuffer) {
    try {
      const message = JSON.parse(messageBuffer.toString());
      console.log(`📥 MQTT message from ${topic}:`, message);

      // Extract channel from topic (format: prefix/channel0/rx)
      const topicParts = topic.split('/');
      const channelPart = topicParts[topicParts.length - 2]; // Get "channel0"
      const channelIndex = parseInt(channelPart.replace('channel', ''));

      if (isNaN(channelIndex)) {
        console.error('❌ Invalid channel in MQTT topic:', topic);
        return;
      }

      // Forward MQTT message to all radios on the appropriate channel
      const text = message.text || message.message || '';
      if (!text) {
        console.warn('⚠️  MQTT message has no text content');
        return;
      }

      console.log(`🌉 Forwarding MQTT message to radios on channel ${channelIndex}: "${text}"`);

      // Send to all connected radios
      for (const [radioId, radio] of this.radios.entries()) {
        try {
          await radio.protocol.sendMessage(text, channelIndex, { wantAck: true });
          console.log(`✅ Forwarded MQTT message to ${radioId}`);
        } catch (error) {
          console.error(`❌ Failed to forward MQTT message to ${radioId}:`, error);
        }
      }

    } catch (error) {
      console.error('❌ Error handling MQTT message:', error);
    }
  }

  /**
   * Test MQTT connection
   */
  async testMQTT(ws) {
    try {
      if (!this.mqttBrokerUrl) {
        ws.send(JSON.stringify({
          type: 'mqtt-test-result',
          success: false,
          error: 'MQTT broker URL not configured'
        }));
        return;
      }

      // Try to connect temporarily
      const testClient = mqtt.connect(this.mqttBrokerUrl, {
        clientId: `mesh-bridge-test-${Date.now()}`,
        username: this.mqttUsername || undefined,
        password: this.mqttPassword || undefined,
        connectTimeout: 10000
      });

      testClient.on('connect', () => {
        console.log('✅ MQTT test connection successful');
        testClient.end();
        ws.send(JSON.stringify({
          type: 'mqtt-test-result',
          success: true
        }));
      });

      testClient.on('error', (error) => {
        console.error('❌ MQTT test connection failed:', error);
        testClient.end();
        ws.send(JSON.stringify({
          type: 'mqtt-test-result',
          success: false,
          error: error.message
        }));
      });

      // Timeout after 10 seconds
      setTimeout(() => {
        if (testClient.connected) {
          testClient.end();
        } else {
          ws.send(JSON.stringify({
            type: 'mqtt-test-result',
            success: false,
            error: 'Connection timeout'
          }));
        }
      }, 10000);

    } catch (error) {
      console.error('❌ MQTT test error:', error);
      ws.send(JSON.stringify({
        type: 'mqtt-test-result',
        success: false,
        error: error.message
      }));
    }
  }

  /**
   * Get MQTT configuration
   */
  async mqttGetConfig(ws) {
    ws.send(JSON.stringify({
      type: 'mqtt-config',
      config: {
        enabled: this.mqttEnabled,
        brokerUrl: this.mqttBrokerUrl,
        username: this.mqttUsername,
        password: this.mqttPassword ? '********' : '', // Mask password
        topicPrefix: this.mqttTopicPrefix,
        qos: this.mqttQos,
        retain: this.mqttRetain,
        connected: this.mqttClient ? this.mqttClient.connected : false
      }
    }));
  }

  /**
   * Set MQTT configuration
   */
  async mqttSetConfig(ws, config) {
    try {
      // Disconnect existing connection if any
      await this.disconnectMQTT();

      // Update configuration
      if (config.brokerUrl !== undefined) this.mqttBrokerUrl = config.brokerUrl;
      if (config.username !== undefined) this.mqttUsername = config.username;
      if (config.password !== undefined && config.password !== '********') {
        this.mqttPassword = config.password;
      }
      if (config.topicPrefix !== undefined) this.mqttTopicPrefix = config.topicPrefix;
      if (config.qos !== undefined) this.mqttQos = config.qos;
      if (config.retain !== undefined) this.mqttRetain = config.retain;

      console.log('✅ MQTT configuration updated');

      // Send confirmation
      ws.send(JSON.stringify({
        type: 'mqtt-config-updated',
        success: true
      }));

      // Broadcast updated config to all clients
      this.broadcast({
        type: 'mqtt-config-changed',
        config: {
          enabled: this.mqttEnabled,
          brokerUrl: this.mqttBrokerUrl,
          username: this.mqttUsername,
          password: this.mqttPassword ? '********' : '',
          topicPrefix: this.mqttTopicPrefix,
          qos: this.mqttQos,
          retain: this.mqttRetain
        }
      });

      // Reconnect if enabled
      if (this.mqttEnabled) {
        await this.connectMQTT();
      }

      // Save configuration to persist settings
      this.saveConfig();

    } catch (error) {
      console.error('❌ Failed to update MQTT config:', error);
      ws.send(JSON.stringify({
        type: 'mqtt-config-updated',
        success: false,
        error: error.message
      }));
    }
  }

  /**
   * Enable/disable MQTT
   */
  async mqttSetEnabled(ws, enabled) {
    try {
      this.mqttEnabled = enabled;
      console.log(`MQTT ${enabled ? 'enabled' : 'disabled'}`);

      if (enabled) {
        await this.connectMQTT();
      } else {
        await this.disconnectMQTT();
      }

      ws.send(JSON.stringify({
        type: 'mqtt-enabled-updated',
        success: true,
        enabled: this.mqttEnabled
      }));

      // Broadcast to all clients
      this.broadcast({
        type: 'mqtt-config-changed',
        config: {
          enabled: this.mqttEnabled,
          brokerUrl: this.mqttBrokerUrl,
          username: this.mqttUsername,
          password: this.mqttPassword ? '********' : '',
          topicPrefix: this.mqttTopicPrefix,
          qos: this.mqttQos,
          retain: this.mqttRetain,
          connected: this.mqttClient ? this.mqttClient.connected : false
        }
      });

      // Save configuration to persist settings
      this.saveConfig();

    } catch (error) {
      console.error('❌ Failed to toggle MQTT:', error);
      ws.send(JSON.stringify({
        type: 'mqtt-enabled-updated',
        success: false,
        error: error.message
      }));
    }
  }

  /**
   * Get advertisement bot configuration
   */
  async adBotGetConfig(ws) {
    ws.send(JSON.stringify({
      type: 'adbot-config',
      config: {
        enabled: this.adBotEnabled,
        interval: this.adBotInterval,
        messages: this.adBotMessages,
        targetRadios: this.adBotTargetRadios,
        channel: this.adBotChannel
      }
    }));
  }

  /**
   * Set advertisement bot configuration
   */
  async adBotSetConfig(ws, config) {
    try {
      // Stop existing timer if running
      this.stopAdvertisementBot();

      // Update configuration
      if (config.enabled !== undefined) this.adBotEnabled = config.enabled;
      if (config.interval !== undefined) this.adBotInterval = config.interval;
      if (Array.isArray(config.messages)) this.adBotMessages = config.messages;
      if (Array.isArray(config.targetRadios)) this.adBotTargetRadios = config.targetRadios;
      if (config.channel !== undefined) this.adBotChannel = config.channel;

      console.log(`✅ Advertisement bot configuration updated (enabled: ${this.adBotEnabled})`);

      // Send confirmation
      ws.send(JSON.stringify({
        type: 'adbot-config-updated',
        success: true
      }));

      // Broadcast updated config to all clients
      this.broadcast({
        type: 'adbot-config-changed',
        config: {
          enabled: this.adBotEnabled,
          interval: this.adBotInterval,
          messages: this.adBotMessages,
          targetRadios: this.adBotTargetRadios,
          channel: this.adBotChannel
        }
      });

      // Restart bot if enabled
      if (this.adBotEnabled) {
        this.setupAdvertisementBot();
      }

      // Save configuration to persist settings
      this.saveConfig();

    } catch (error) {
      console.error('❌ Failed to update advertisement bot config:', error);
      ws.send(JSON.stringify({
        type: 'adbot-config-updated',
        success: false,
        error: error.message
      }));
    }
  }

  /**
   * Test advertisement bot by sending an immediate advertisement
   */
  async adBotTest(ws) {
    try {
      if (this.adBotMessages.length === 0) {
        ws.send(JSON.stringify({
          type: 'adbot-test-result',
          success: false,
          error: 'No advertisement messages configured'
        }));
        return;
      }

      // Send an advertisement immediately
      await this.sendAdvertisement();

      ws.send(JSON.stringify({
        type: 'adbot-test-result',
        success: true
      }));
    } catch (error) {
      console.error('❌ Advertisement bot test failed:', error);
      ws.send(JSON.stringify({
        type: 'adbot-test-result',
        success: false,
        error: error.message
      }));
    }
  }

  /**
   * ===== PORT EXCLUSION MANAGEMENT =====
   */

  /**
   * Add a port to the exclusion list
   */
  async excludePort(ws, portPath) {
    try {
      if (!portPath) {
        ws.send(JSON.stringify({
          type: 'port-exclude-result',
          success: false,
          error: 'Port path is required'
        }));
        return;
      }

      if (this.excludedPorts.includes(portPath)) {
        ws.send(JSON.stringify({
          type: 'port-exclude-result',
          success: false,
          error: 'Port is already excluded'
        }));
        return;
      }

      // Check if any radio is currently connected to this port
      for (const [radioId, radio] of this.radios.entries()) {
        if (radio.port === portPath) {
          ws.send(JSON.stringify({
            type: 'port-exclude-result',
            success: false,
            error: 'Cannot exclude port: Radio is currently connected to this port. Disconnect first.'
          }));
          return;
        }
      }

      this.excludedPorts.push(portPath);
      this.saveConfig();

      console.log(`🚫 Excluded port: ${portPath}`);

      ws.send(JSON.stringify({
        type: 'port-exclude-result',
        success: true,
        excludedPorts: this.excludedPorts
      }));

      // Broadcast updated port list to all clients
      this.broadcast({
        type: 'excluded-ports-updated',
        excludedPorts: this.excludedPorts
      });
    } catch (error) {
      console.error('❌ Failed to exclude port:', error);
      ws.send(JSON.stringify({
        type: 'port-exclude-result',
        success: false,
        error: error.message
      }));
    }
  }

  /**
   * Remove a port from the exclusion list
   */
  async includePort(ws, portPath) {
    try {
      if (!portPath) {
        ws.send(JSON.stringify({
          type: 'port-include-result',
          success: false,
          error: 'Port path is required'
        }));
        return;
      }

      const index = this.excludedPorts.indexOf(portPath);
      if (index === -1) {
        ws.send(JSON.stringify({
          type: 'port-include-result',
          success: false,
          error: 'Port is not in the exclusion list'
        }));
        return;
      }

      this.excludedPorts.splice(index, 1);
      this.saveConfig();

      console.log(`✅ Included port: ${portPath}`);

      ws.send(JSON.stringify({
        type: 'port-include-result',
        success: true,
        excludedPorts: this.excludedPorts
      }));

      // Broadcast updated port list to all clients
      this.broadcast({
        type: 'excluded-ports-updated',
        excludedPorts: this.excludedPorts
      });
    } catch (error) {
      console.error('❌ Failed to include port:', error);
      ws.send(JSON.stringify({
        type: 'port-include-result',
        success: false,
        error: error.message
      }));
    }
  }

  /**
   * Get list of excluded ports
   */
  async getExcludedPorts(ws) {
    try {
      ws.send(JSON.stringify({
        type: 'excluded-ports',
        excludedPorts: this.excludedPorts
      }));
    } catch (error) {
      console.error('❌ Failed to get excluded ports:', error);
      ws.send(JSON.stringify({
        type: 'error',
        error: error.message
      }));
    }
  }

  /**
   * ===== PUBLIC CHANNEL MANAGEMENT =====
   */

  /**
   * Get public channel configuration
   */
  async getPublicChannelConfig(ws) {
    try {
      ws.send(JSON.stringify({
        type: 'public-channel-config',
        disablePublicChannel: this.disablePublicChannel,
        publicChannelPSK: this.publicChannelPSK
      }));
    } catch (error) {
      console.error('❌ Failed to get public channel config:', error);
      ws.send(JSON.stringify({
        type: 'error',
        error: error.message
      }));
    }
  }

  /**
   * Set public channel enabled/disabled
   */
  async setPublicChannelConfig(ws, disabled) {
    try {
      this.disablePublicChannel = disabled;
      this.saveConfig();

      console.log(`${disabled ? '🚫' : '✅'} Public channel (AQ==): ${disabled ? 'DISABLED (private only)' : 'ENABLED'}`);

      ws.send(JSON.stringify({
        type: 'public-channel-config-result',
        success: true,
        disablePublicChannel: this.disablePublicChannel
      }));

      // Broadcast to all clients
      this.broadcast({
        type: 'public-channel-config-updated',
        disablePublicChannel: this.disablePublicChannel
      });
    } catch (error) {
      console.error('❌ Failed to set public channel config:', error);
      ws.send(JSON.stringify({
        type: 'public-channel-config-result',
        success: false,
        error: error.message
      }));
    }
  }

  /**
   * Connect to Discord bot
   */
  async connectDiscordBot() {
    try {
      // Validate bot token before attempting connection
      if (!this.discordBotToken || this.discordBotToken.trim() === '') {
        console.error('❌ Cannot connect Discord bot: Bot token is not set');
        this.discordClient = null;
        return;
      }

      if (!this.discordChannelId || this.discordChannelId.trim() === '') {
        console.error('❌ Cannot connect Discord bot: Channel ID is not set');
        this.discordClient = null;
        return;
      }

      console.log('🤖 Connecting to Discord bot...');
      console.log(`🤖 Using channel ID: ${this.discordChannelId}`);

      // Disconnect existing client if any
      if (this.discordClient) {
        await this.disconnectDiscordBot();
      }

      // Create Discord client with required intents
      this.discordClient = new Client({
        intents: [
          GatewayIntentBits.Guilds,
          GatewayIntentBits.GuildMessages,
          GatewayIntentBits.MessageContent
        ]
      });

      // Handle clientReady event (renamed from 'ready' in Discord.js v14+)
      this.discordClient.once('clientReady', () => {
        console.log(`✅ Discord bot connected as ${this.discordClient.user.tag}`);
      });

      // Handle message events
      this.discordClient.on('messageCreate', async (message) => {
        // Ignore bot's own messages
        if (message.author.bot) return;

        // Only listen to the configured channel
        if (message.channelId !== this.discordChannelId) return;

        console.log(`📩 Discord message from ${message.author.username}: ${message.content}`);

        // Forward message to mesh network on channel 0
        try {
          const radios = Array.from(this.radios.values());
          if (radios.length === 0) {
            await message.reply('⚠️ No radios connected to bridge');
            return;
          }

          // Send to first radio (or all radios if you want broadcast)
          const radio = radios[0];
          await this.sendMessage(null, radio.port, 0, message.content);

          // React to message to show it was sent
          await message.react('✅');
        } catch (error) {
          console.error('❌ Error forwarding Discord message to mesh:', error);
          await message.react('❌');
        }
      });

      // Handle errors
      this.discordClient.on('error', (error) => {
        console.error('❌ Discord bot error:', error);
      });

      // Login to Discord
      console.log('🤖 Logging in to Discord...');
      await this.discordClient.login(this.discordBotToken);

    } catch (error) {
      console.error('❌ Failed to connect Discord bot:', error);

      // Provide helpful error message for common issues
      if (error.message && error.message.includes('disallowed intents')) {
        console.error(`\n⚠️  DISCORD BOT SETUP REQUIRED:`);
        console.error(`   Go to https://discord.com/developers/applications`);
        console.error(`   Select your bot → Bot → Privileged Gateway Intents`);
        console.error(`   Enable: ✅ Message Content Intent`);
        console.error(`   Enable: ✅ Server Members Intent (optional)`);
        console.error(`   Save changes and try again\n`);
      } else if (error.message && error.message.includes('TOKEN_INVALID')) {
        console.error(`\n⚠️  Invalid bot token. Get a new token from Discord Developer Portal\n`);
      }

      this.discordClient = null;
    }
  }

  /**
   * Disconnect Discord bot
   */
  async disconnectDiscordBot() {
    if (this.discordClient) {
      console.log('🤖 Disconnecting Discord bot...');
      this.discordClient.destroy();
      this.discordClient = null;
      console.log('✅ Discord bot disconnected');
    }
  }

  /**
   * Send message to Discord via webhook
   */
  async sendToDiscord(text, title = '📡 Meshtastic Bridge') {
    if (!this.discordWebhook) {
      return false;
    }

    try {
      const response = await fetch(this.discordWebhook, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: this.discordUsername,
          avatar_url: this.discordAvatarUrl || undefined,
          content: text
        }),
        agent: this.httpsAgent
      });

      if (response.ok) {
        console.log(`💬 Discord webhook message sent`);
        return true;
      } else {
        console.error(`Discord webhook API error: ${response.status}`);
        return false;
      }
    } catch (error) {
      console.error('❌ Error sending Discord webhook message:', error);
      return false;
    }
  }

  /**
   * Send message to Discord via bot
   */
  async sendDiscordBotMessage(text, author = 'Mesh Network') {
    if (!this.discordClient || !this.discordChannelId) {
      return false;
    }

    try {
      const channel = await this.discordClient.channels.fetch(this.discordChannelId);
      if (channel && channel.isTextBased()) {
        await channel.send(`**${author}**: ${text}`);
        return true;
      }
    } catch (error) {
      // Provide helpful error messages for common issues
      if (error.code === 50001) {
        console.error(`\n❌ Discord Bot Error: Missing Access (Code 50001)`);
        console.error(`   Channel ID: ${this.discordChannelId}`);
        console.error(`\n⚠️  DISCORD BOT ACCESS REQUIRED:`);
        console.error(`   1. Make sure bot is invited to your Discord server:`);
        console.error(`      https://discord.com/api/oauth2/authorize?client_id=YOUR_CLIENT_ID&permissions=68608&scope=bot`);
        console.error(`   2. In Discord server settings → Roles:`);
        console.error(`      Give your bot role these permissions:`);
        console.error(`      ✅ View Channels`);
        console.error(`      ✅ Send Messages`);
        console.error(`      ✅ Read Message History`);
        console.error(`   3. In the specific channel settings:`);
        console.error(`      Make sure bot has access to channel #${this.discordChannelId}\n`);
      } else if (error.code === 10003) {
        console.error(`\n❌ Discord Bot Error: Unknown Channel (Code 10003)`);
        console.error(`   Channel ID ${this.discordChannelId} doesn't exist or bot can't see it`);
        console.error(`   Double-check the channel ID is correct\n`);
      } else {
        console.error('❌ Error sending Discord bot message:', error);
      }
    }
    return false;
  }

  /**
   * Setup advertisement bot interval
   */
  setupAdvertisementBot() {
    // Clear any existing timer
    if (this.adBotTimer) {
      clearInterval(this.adBotTimer);
      this.adBotTimer = null;
    }

    if (!this.adBotEnabled || this.adBotMessages.length === 0) {
      console.log('⚠️  Advertisement bot enabled but no messages configured');
      return;
    }

    console.log(`📢 Advertisement bot starting with ${this.adBotMessages.length} message(s), interval: ${this.adBotInterval / 1000}s`);

    // Send first advertisement immediately
    setTimeout(() => this.sendAdvertisement(), 5000); // Wait 5 seconds after startup

    // Setup recurring advertisements
    this.adBotTimer = setInterval(() => {
      this.sendAdvertisement();
    }, this.adBotInterval);
  }

  /**
   * Send advertisement message
   */
  async sendAdvertisement() {
    if (!this.adBotEnabled || this.adBotMessages.length === 0) {
      return;
    }

    // Determine which radios to target
    const targetRadios = this.adBotTargetRadios.length > 0
      ? this.adBotTargetRadios
      : Array.from(this.radios.keys());

    if (targetRadios.length === 0) {
      console.log('⚠️  No radios available for advertisement');
      return;
    }

    // Get the next message to send (rotate through messages)
    const message = this.adBotMessages[this.adBotMessageIndex];
    this.adBotMessageIndex = (this.adBotMessageIndex + 1) % this.adBotMessages.length;

    console.log(`📢 Sending advertisement: "${message}"`);

    // Send from each target radio
    for (const radioId of targetRadios) {
      const radio = this.radios.get(radioId);
      if (!radio || radio.status !== 'connected') {
        continue;
      }

      try {
        // Use the sendText method to send the advertisement
        await this.sendText(null, radioId, message, this.adBotChannel);
        console.log(`✅ Advertisement sent from radio ${radioId} on channel ${this.adBotChannel}`);

        // Track last send time
        this.adBotLastSent.set(radioId, Date.now());
      } catch (error) {
        console.error(`❌ Failed to send advertisement from radio ${radioId}:`, error);
      }
    }
  }

  /**
   * Stop advertisement bot
   */
  stopAdvertisementBot() {
    if (this.adBotTimer) {
      clearInterval(this.adBotTimer);
      this.adBotTimer = null;
      console.log('📢 Advertisement bot stopped');
    }
  }

  /**
   * Broadcast message to all connected WebSocket clients
   */
  broadcast(data) {
    const message = JSON.stringify(data);
    this.clients.forEach(client => {
      if (client.readyState === 1) { // WebSocket.OPEN
        try {
          client.send(message);
        } catch (error) {
          console.error('❌ Error broadcasting to client:', error);
        }
      }
    });
  }

  /**
   * Shutdown the server gracefully
   */
  async shutdown() {
    // Write the node database and message history before exiting
    this.store?.saveNow();
    this.weatherAlerts?.stop();

    console.log('\n🛑 Shutting down bridge server...');

    // Stop advertisement bot
    this.stopAdvertisementBot();

    // Disconnect all radios
    for (const [radioId, radio] of this.radios.entries()) {
      try {
        await radio.transport.disconnect();
        console.log(`📻 Disconnected ${radioId}`);
      } catch (error) {
        console.error(`Error disconnecting ${radioId}:`, error);
      }
    }

    // Close WebSocket server
    if (this.wss) {
      this.wss.close();
    }

    console.log('✅ Bridge server shut down');
    process.exit(0);
  }
}

// Main entry point
// Default to port 8888 (less commonly used than 8080)
// Can be overridden with BRIDGE_PORT environment variable or .env.port file
const port = process.env.BRIDGE_PORT || 8888;
const server = new MeshtasticBridgeServer(port);

server.start().catch(error => {
  console.error('❌ Failed to start server:', error);
  process.exit(1);
});

// Handle graceful shutdown
process.on('SIGINT', async () => {
  await server.shutdown();
});

process.on('SIGTERM', async () => {
  await server.shutdown();
});

// Global error handlers to prevent crashes
process.on('uncaughtException', (error) => {
  console.error('❌ Uncaught exception:', error);
  // Don't exit - keep server running
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('❌ Unhandled rejection at:', promise, 'reason:', reason);
  // Don't exit - keep server running
});

export default MeshtasticBridgeServer;
