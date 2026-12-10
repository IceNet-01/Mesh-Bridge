import { useEffect, useMemo, useRef, useState, type Ref } from 'react';
import { createPortal } from 'react-dom';
import { Message, MeshNode, Radio } from '../types';
import { useStore } from '../store/useStore';

interface MessageMonitorProps {
  messages: Message[];
  radios: Radio[];
}

const CHANNELS = [0, 1, 2, 3, 4, 5, 6, 7];
const MAX_LENGTH = 200;

function messageText(msg: Message): string {
  return msg.payload?.text || msg.text || (msg.payload?.raw ? `[Binary: ${msg.payload.raw.length} bytes]` : '');
}

/** True for the broadcast address in any of the forms the server uses */
function isBroadcast(to: number | string | undefined | null): boolean {
  return to === undefined || to === null || to === 0xffffffff || to === 'broadcast' || to === '^all' || to === '!ffffffff';
}

/** A node id as the server sends it (number or "!a1b2c3d4") as a node number */
function toNodeNum(id: number | string): number | null {
  if (typeof id === 'number') return id > 0 && id !== 0xffffffff ? id : null;
  if (typeof id === 'string' && id.startsWith('!')) {
    const n = parseInt(id.slice(1), 16);
    return Number.isInteger(n) && n > 0 && n !== 0xffffffff ? n : null;
  }
  const n = parseInt(id, 10);
  return Number.isInteger(n) && n > 0 && n !== 0xffffffff ? n : null;
}

function StatusBadges({ msg }: { msg: Message }) {
  return (
    <>
      {!isBroadcast(msg.to) && (
        <span className="badge bg-purple-900/50 text-purple-300 border border-purple-700/50">DM</span>
      )}
      {msg.sent && <span className="badge-primary">Sent</span>}
      {msg.forwarded && <span className="badge-success">Forwarded</span>}
      {msg.duplicate && <span className="badge-warning">Duplicate</span>}
      {!msg.sent && !msg.forwarded && !msg.duplicate && <span className="badge-info">Received</span>}
    </>
  );
}

function MessageMonitor({ messages, radios }: MessageMonitorProps) {
  const sendMessage = useStore((state) => state.sendMessage);
  const nodes = useStore((state) => state.nodes);
  const composeTarget = useStore((state) => state.composeTarget);
  const setComposeTarget = useStore((state) => state.setComposeTarget);

  const [filter, setFilter] = useState<'all' | 'dm' | 'forwarded' | 'duplicate'>('all');
  const [searchTerm, setSearchTerm] = useState('');

  // Send message form state
  const [selectedRadio, setSelectedRadio] = useState<string>('all');
  const [messageText_, setMessageText] = useState('');
  const [channel, setChannel] = useState(0);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [sendSuccess, setSendSuccess] = useState(false);
  const [showOptions, setShowOptions] = useState(false);
  const [footerSlot, setFooterSlot] = useState<HTMLElement | null>(null);
  // Direct-message recipient (node number); null = broadcast on the channel
  const [recipient, setRecipient] = useState<number | null>(null);
  const mobileInputRef = useRef<HTMLInputElement>(null);
  const desktopInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setFooterSlot(document.getElementById('mobile-footer'));
  }, []);

  const focusComposer = () => {
    setTimeout(() => {
      const mobile = mobileInputRef.current;
      (mobile && mobile.offsetParent !== null ? mobile : desktopInputRef.current)?.focus();
    }, 50);
  };

  // "Message" on a node (Nodes view) opens this view with that node as the recipient
  useEffect(() => {
    if (composeTarget !== null) {
      setRecipient(composeTarget);
      setComposeTarget(null);
      focusComposer();
    }
  }, [composeTarget, setComposeTarget]);

  const connectedRadios = radios.filter((r) => r.status === 'connected');

  // Our own radios' node numbers: no "Reply" to ourselves, not offered as recipients
  const ownNodeNums = useMemo(() => {
    const set = new Set<number>();
    for (const r of radios) {
      const n = r.nodeInfo?.nodeId ? toNodeNum(r.nodeInfo.nodeId) : null;
      if (n) set.add(n);
    }
    return set;
  }, [radios]);

  const recipientOptions = useMemo(
    () =>
      nodes
        .filter((n) => typeof n.num === 'number' && !ownNodeNums.has(n.num))
        .sort((a, b) => new Date(b.lastHeard).getTime() - new Date(a.lastHeard).getTime()),
    [nodes, ownNodeNums]
  );

  // Node lookup by number and by !id, so senders show their names instead of raw numbers
  const nodeLookup = useMemo(() => {
    const map = new Map<string, MeshNode>();
    for (const node of nodes) {
      map.set(String(node.num), node);
      if (node.nodeId) map.set(node.nodeId, node);
    }
    return map;
  }, [nodes]);

  const nodeName = (id: number | string): string | null => {
    const node = nodeLookup.get(String(id));
    return node ? node.longName || node.shortName || null : null;
  };

  const formatNodeId = (id: number | string): string => {
    if (typeof id === 'number') {
      if (id === 0xffffffff) return 'Broadcast';
      return `!${id.toString(16).padStart(8, '0')}`;
    }
    return id;
  };

  const handleSendMessage = async () => {
    if (!messageText_.trim()) {
      setSendError('Message cannot be empty');
      return;
    }

    if (radios.length === 0) {
      setSendError('No radios connected');
      return;
    }

    setSending(true);
    setSendError(null);
    setSendSuccess(false);

    try {
      const destination = recipient ?? undefined;
      if (selectedRadio === 'all' && destination === undefined) {
        // Broadcast from all connected radios
        await Promise.all(connectedRadios.map((radio) => sendMessage(radio.id, messageText_, channel)));
      } else {
        // A specific radio; a direct message goes out once (first connected radio unless one is picked)
        const radioId = selectedRadio === 'all' ? connectedRadios[0]?.id : selectedRadio;
        if (!radioId) throw new Error('No radios connected');
        await sendMessage(radioId, messageText_, channel, destination);
      }

      setSendSuccess(true);
      setMessageText('');

      // Clear success message after 3 seconds
      setTimeout(() => setSendSuccess(false), 3000);
    } catch (error) {
      setSendError(error instanceof Error ? error.message : 'Failed to send message');
    } finally {
      setSending(false);
    }
  };

  const getRadioName = (radioId: string) => {
    const radio = radios.find((r) => r.id === radioId);
    return radio ? radio.name : radioId;
  };

  const canReply = (msg: Message) => {
    const n = toNodeNum(msg.from);
    return !msg.sent && n !== null && !ownNodeNums.has(n);
  };

  const replyTo = (msg: Message) => {
    const n = toNodeNum(msg.from);
    if (n === null) return;
    setRecipient(n);
    setChannel(msg.channel ?? 0);
    focusComposer();
  };

  const filteredMessages = messages.filter((msg) => {
    if (filter === 'dm' && isBroadcast(msg.to)) return false;
    if (filter === 'forwarded' && !msg.forwarded) return false;
    if (filter === 'duplicate' && !msg.duplicate) return false;

    if (searchTerm) {
      const search = searchTerm.toLowerCase();
      return (
        msg.from.toString().includes(search) ||
        msg.to.toString().includes(search) ||
        formatNodeId(msg.from).toLowerCase().includes(search) ||
        (nodeName(msg.from) || '').toLowerCase().includes(search) ||
        messageText(msg).toLowerCase().includes(search) ||
        getRadioName(msg.fromRadio).toLowerCase().includes(search)
      );
    }

    return true;
  });

  const noRadios = radios.length === 0;
  const canSend = !sending && !!messageText_.trim() && !noRadios;

  const radioSelect = (
    <select
      value={selectedRadio}
      onChange={(e) => setSelectedRadio(e.target.value)}
      className="input w-full"
      disabled={sending || noRadios}
      aria-label="Send from radio"
    >
      <option value="all">All Radios ({connectedRadios.length})</option>
      {connectedRadios.map((radio) => (
        <option key={radio.id} value={radio.id}>
          {radio.name}
        </option>
      ))}
    </select>
  );

  const recipientName = recipient !== null ? nodeName(recipient) || formatNodeId(recipient) : null;

  const recipientSelect = (
    <select
      value={recipient ?? ''}
      onChange={(e) => setRecipient(e.target.value ? parseInt(e.target.value, 10) : null)}
      className="input w-full"
      disabled={sending}
      aria-label="Recipient"
    >
      <option value="">Everyone (channel broadcast)</option>
      {recipient !== null && !recipientOptions.some((n) => n.num === recipient) && (
        <option value={recipient}>{recipientName}</option>
      )}
      {recipientOptions.map((n) => (
        <option key={n.nodeId} value={n.num}>
          {n.longName || n.shortName} ({n.nodeId})
        </option>
      ))}
    </select>
  );

  const channelSelect = (
    <select
      value={channel}
      onChange={(e) => setChannel(parseInt(e.target.value, 10) || 0)}
      className="input w-full"
      disabled={sending}
      aria-label="Channel"
    >
      {CHANNELS.map((c) => (
        <option key={c} value={c}>
          Channel {c}
        </option>
      ))}
    </select>
  );

  const textInput = (className: string, ref?: Ref<HTMLInputElement>) => (
    <input
      ref={ref}
      type="text"
      value={messageText_}
      onChange={(e) => setMessageText(e.target.value)}
      onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && canSend && handleSendMessage()}
      placeholder={noRadios ? 'No radio connected' : recipientName ? `Direct message to ${recipientName}…` : 'Message to the mesh…'}
      className={className}
      disabled={sending || noRadios}
      maxLength={MAX_LENGTH}
      enterKeyHint="send"
      autoComplete="off"
      aria-label="Message text"
    />
  );

  const statusMessages = (
    <>
      {sendError && (
        <div className="bg-red-500/10 border border-red-500/50 rounded-lg px-4 py-2 text-red-400 text-sm">{sendError}</div>
      )}
      {sendSuccess && (
        <div className="bg-green-500/10 border border-green-500/50 rounded-lg px-4 py-2 text-green-400 text-sm">
          Message sent successfully!
        </div>
      )}
    </>
  );

  const filterButton = (value: typeof filter, label: string, count: number) => (
    <button
      onClick={() => setFilter(value)}
      className={`flex-1 md:flex-none min-h-[44px] px-3 md:px-4 py-2 rounded-lg text-sm md:text-base font-medium transition-all whitespace-nowrap ${
        filter === value ? 'bg-primary-600 text-white' : 'bg-slate-800 text-slate-400 hover:text-white'
      }`}
      aria-pressed={filter === value}
    >
      {label} ({count})
    </button>
  );

  return (
    <div className="space-y-4 md:space-y-6">
      <div>
        <h2 className="text-3xl font-bold text-white mb-2">Message Monitor</h2>
        <p className="text-slate-400 hidden sm:block">Real-time message traffic and forwarding status</p>
      </div>

      {/* Send Message Form (tablet/desktop; phones use the composer pinned at the bottom) */}
      <div className="card p-4 md:p-6 hidden md:block">
        <h3 className="text-lg font-semibold text-white mb-4">Send Message</h3>

        <div className="grid grid-cols-4 gap-4 mb-4">
          <div className="col-span-2">
            <label className="block text-sm font-medium text-slate-300 mb-2">To</label>
            {recipientSelect}
          </div>

          <div>
            <label className="block text-sm font-medium text-slate-300 mb-2">Radio</label>
            {radioSelect}
          </div>

          <div>
            <label className="block text-sm font-medium text-slate-300 mb-2">Channel</label>
            {channelSelect}
          </div>

          <div className="col-span-4">
            <label className="block text-sm font-medium text-slate-300 mb-2">Message</label>
            <div className="flex gap-2">
              {textInput('input flex-1 min-w-0', desktopInputRef)}
              <button onClick={handleSendMessage} disabled={!canSend} className="btn-primary px-6">
                {sending ? 'Sending...' : 'Send'}
              </button>
            </div>
          </div>
        </div>

        <div className="space-y-2">{statusMessages}</div>
        {noRadios && (
          <div className="bg-yellow-500/10 border border-yellow-500/50 rounded-lg px-4 py-2 text-yellow-400 text-sm">
            No radios connected. Connect a radio to send messages.
          </div>
        )}
      </div>

      {/* Filters */}
      <div className="flex flex-col md:flex-row md:flex-wrap md:items-center gap-2 md:gap-4">
        <div className="flex gap-2">
          {filterButton('all', 'All', messages.length)}
          {filterButton('dm', 'DMs', messages.filter((m) => !isBroadcast(m.to)).length)}
          {filterButton('forwarded', 'Fwd', messages.filter((m) => m.forwarded).length)}
          {filterButton('duplicate', 'Dupes', messages.filter((m) => m.duplicate).length)}
        </div>

        <div className="flex-1 md:min-w-[200px]">
          <input
            type="search"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            placeholder="Search text, sender, radio…"
            className="input w-full"
            aria-label="Search messages"
          />
        </div>
      </div>

      {/* Messages as cards (phones) */}
      <ul className="md:hidden space-y-2">
        {filteredMessages.length === 0 ? (
          <li className="card p-8 text-center text-slate-400">No messages to display</li>
        ) : (
          filteredMessages.map((msg) => {
            const name = nodeName(msg.from);
            const text = messageText(msg);
            return (
              <li key={msg.id} className="card p-3">
                <div className="flex items-baseline gap-2">
                  <span className="flex-1 min-w-0 truncate font-medium text-white">
                    {name || formatNodeId(msg.from)}
                  </span>
                  <time className="flex-shrink-0 text-xs text-slate-400">
                    {new Date(msg.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                  </time>
                </div>
                {text && <p className="mt-1 text-slate-200 break-words whitespace-pre-wrap">{text}</p>}
                <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-400">
                  <StatusBadges msg={msg} />
                  <span>Ch {msg.channel}</span>
                  <span>→ {nodeName(msg.to) || formatNodeId(msg.to)}</span>
                  <span className="truncate max-w-[45%]">via {getRadioName(msg.fromRadio)}</span>
                  {msg.snr != null && <span>SNR {msg.snr}</span>}
                  {canReply(msg) && (
                    <button
                      onClick={() => replyTo(msg)}
                      className="ml-auto -my-2 -mr-1 min-h-[44px] px-3 rounded-lg text-sm font-medium text-primary-300 active:bg-slate-700"
                      aria-label={`Reply to ${name || formatNodeId(msg.from)} directly`}
                    >
                      ↩ Reply
                    </button>
                  )}
                </div>
              </li>
            );
          })
        )}
      </ul>

      {/* Messages Table (tablet/desktop) */}
      <div className="card overflow-hidden hidden md:block">
        <div className="overflow-x-auto">
          <table className="w-full">
            <thead className="bg-slate-900/50 border-b border-slate-700">
              <tr>
                <th className="px-4 py-3 text-left text-xs font-medium text-slate-400 uppercase">Time</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-slate-400 uppercase">From Radio</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-slate-400 uppercase">Sender</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-slate-400 uppercase">Recipient</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-slate-400 uppercase">Message</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-slate-400 uppercase">Channel</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-slate-400 uppercase">Port</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-slate-400 uppercase">Status</th>
                <th className="px-4 py-3"><span className="sr-only">Reply</span></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-700/50">
              {filteredMessages.length === 0 ? (
                <tr>
                  <td colSpan={9} className="px-4 py-12 text-center text-slate-400">
                    No messages to display
                  </td>
                </tr>
              ) : (
                filteredMessages.map((msg) => (
                  <tr key={msg.id} className="hover:bg-slate-800/30 transition-colors">
                    <td className="px-4 py-3 text-sm text-slate-300">{new Date(msg.timestamp).toLocaleTimeString()}</td>
                    <td className="px-4 py-3 text-sm text-white font-medium">{getRadioName(msg.fromRadio)}</td>
                    <td className="px-4 py-3 text-sm text-slate-300" title={String(msg.from)}>
                      {nodeName(msg.from) && <div className="text-white">{nodeName(msg.from)}</div>}
                      <div className="font-mono text-xs text-slate-400">{formatNodeId(msg.from)}</div>
                    </td>
                    <td className="px-4 py-3 text-sm text-slate-300 font-mono" title={String(msg.to)}>
                      {nodeName(msg.to) || formatNodeId(msg.to)}
                    </td>
                    <td className="px-4 py-3 text-sm text-slate-300 max-w-xs truncate" title={messageText(msg) || 'No text data'}>
                      {messageText(msg) || '-'}
                    </td>
                    <td className="px-4 py-3 text-sm text-slate-300">{msg.channel}</td>
                    <td className="px-4 py-3 text-sm text-slate-300">{msg.portnum}</td>
                    <td className="px-4 py-3">
                      <div className="flex gap-2">
                        <StatusBadges msg={msg} />
                      </div>
                    </td>
                    <td className="px-4 py-3 text-right">
                      {canReply(msg) && (
                        <button
                          onClick={() => replyTo(msg)}
                          className="text-sm text-primary-300 hover:text-primary-200 whitespace-nowrap"
                          title="Reply with a direct message"
                        >
                          ↩ Reply
                        </button>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Composer pinned above the bottom tabs (phones), within thumb reach. It is rendered
          into App's #mobile-footer slot, outside the scrolling list. */}
      {footerSlot && createPortal(
      <div className="md:hidden px-3 pt-2 pb-2 bg-slate-950/95 backdrop-blur border-t border-slate-800 space-y-2">
        {statusMessages}
        {recipient !== null && !showOptions && (
          <div className="flex items-center gap-2 text-sm">
            <span className="badge bg-purple-900/50 text-purple-300 border border-purple-700/50">DM</span>
            <span className="flex-1 min-w-0 truncate text-slate-300">to {recipientName}</span>
            <button
              onClick={() => setRecipient(null)}
              className="min-h-[44px] -my-2 px-3 text-slate-400 active:text-white"
              aria-label="Back to channel broadcast"
            >
              ✕ Everyone
            </button>
          </div>
        )}
        {showOptions && (
          <div className="grid grid-cols-2 gap-2">
            <div className="col-span-2">{recipientSelect}</div>
            {radioSelect}
            {channelSelect}
          </div>
        )}
        <div className="flex items-center gap-2">
          <button
            onClick={() => setShowOptions((v) => !v)}
            className={`flex-shrink-0 min-h-[44px] px-3 rounded-lg text-sm font-medium border ${
              showOptions ? 'bg-slate-700 border-slate-500 text-white' : 'bg-slate-800 border-slate-600 text-slate-300'
            }`}
            aria-expanded={showOptions}
            aria-label="Recipient, radio and channel options"
          >
            {recipient !== null ? 'DM' : `Ch ${channel}`}
          </button>
          {textInput('input flex-1 min-w-0', mobileInputRef)}
          <button onClick={handleSendMessage} disabled={!canSend} className="btn-primary flex-shrink-0 min-h-[44px] px-4">
            {sending ? '…' : 'Send'}
          </button>
        </div>
        {messageText_.length > MAX_LENGTH - 40 && (
          <p className="text-right text-xs text-slate-400">
            {messageText_.length}/{MAX_LENGTH}
          </p>
        )}
      </div>,
      footerSlot)}
    </div>
  );
}

export default MessageMonitor;
