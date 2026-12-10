import { Component, ReactNode, Suspense } from 'react';

const RELOAD_FLAG = 'mesh-bridge-chunk-reload';

/** A spinner while a view's code loads. */
function Loading() {
  return (
    <div className="flex items-center justify-center py-16 text-slate-400" role="status">
      <svg className="w-6 h-6 animate-spin mr-3" fill="none" viewBox="0 0 24 24">
        <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
        <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
      </svg>
      Loading…
    </div>
  );
}

interface BoundaryState {
  error: Error | null;
}

/**
 * Catches a view that fails to load. After the bridge is updated, an open dashboard may ask
 * for code files that no longer exist: then reload once to get the new version.
 */
class ViewErrorBoundary extends Component<{ children: ReactNode; resetKey: string }, BoundaryState> {
  state: BoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): BoundaryState {
    return { error };
  }

  componentDidCatch(error: Error) {
    const isChunkError = /dynamically imported module|Importing a module script failed|module script|Loading chunk/i.test(
      error?.message || ''
    );
    if (isChunkError && !sessionStorage.getItem(RELOAD_FLAG)) {
      sessionStorage.setItem(RELOAD_FLAG, '1');
      window.location.reload();
    }
  }

  componentDidUpdate(prev: { resetKey: string }) {
    if (prev.resetKey !== this.props.resetKey && this.state.error) this.setState({ error: null });
  }

  render() {
    if (this.state.error) {
      return (
        <div className="card p-6 text-center space-y-3">
          <p className="text-white font-medium">This view couldn’t be loaded.</p>
          <p className="text-sm text-slate-400">{this.state.error.message}</p>
          <button className="btn-primary" onClick={() => window.location.reload()}>
            Reload
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

/** Wraps a (lazy) view: loading spinner + error boundary. */
export function ViewLoader({ children, viewKey }: { children: ReactNode; viewKey: string }) {
  return (
    <ViewErrorBoundary resetKey={viewKey}>
      <Suspense fallback={<Loading />}>{children}</Suspense>
    </ViewErrorBoundary>
  );
}

// A successful start clears the one-time reload flag
if (typeof window !== 'undefined') {
  window.addEventListener('load', () => setTimeout(() => sessionStorage.removeItem(RELOAD_FLAG), 10000));
}
