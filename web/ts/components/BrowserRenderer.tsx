import { useEffect, useRef } from 'preact/hooks';
import { startInvocation, type InputMessage, type LogLevel, type Renderer } from '../util/renderer.js';

// The renderer area: one invocation per mount. The protocol, budgets and
// lifecycle live in util/renderer.ts; this component only provides the
// sandboxed frame. Diagnostics and failures are reported upwards because the
// disclosure and the explanation must outlive this component, which unmounts
// as soon as the view falls back to the original.
//
// A fresh invocation needs a fresh mount: the parent keys this component by
// message, renderer revision and attempt.

export interface BrowserRendererProps {
  message: InputMessage;
  renderer: Renderer;
  onStart: () => void;
  onDiagnostic: (level: LogLevel, text: string) => void;
  onComplete: () => void;
  onFailure: (text: string) => void;
}

export function BrowserRenderer(props: BrowserRendererProps) {
  const container = useRef<HTMLDivElement>(null);
  const latest = useRef(props);
  latest.current = props;

  useEffect(() => {
    latest.current.onStart();
    const invocation = startInvocation(latest.current.message, latest.current.renderer, {
      mount(src, title, onLoad) {
        const frame = document.createElement('iframe');
        frame.title = title;
        frame.className = 'renderer-frame';
        // The only token: an opaque origin, no forms, popups, downloads or top navigation.
        frame.setAttribute('sandbox', 'allow-scripts');
        frame.setAttribute('referrerpolicy', 'no-referrer');
        frame.addEventListener('load', onLoad);
        frame.src = src; // set before attaching, so there is no about:blank load to mistake for the document
        container.current?.append(frame);
        return {
          post(message, transfer) {
            const target = frame.contentWindow;
            if (!target) throw new Error('frame has no window');
            // The frame's origin is opaque, so "*" is the only target origin
            // that can address it; the port, not the origin, authenticates.
            target.postMessage(message, '*', transfer);
          },
          remove() {
            frame.removeEventListener('load', onLoad);
            frame.remove();
          },
        };
      },
    }, {
      onDiagnostic: (level, text) => latest.current.onDiagnostic(level, text),
      onComplete: () => latest.current.onComplete(),
      onFailure: text => latest.current.onFailure(text),
    });
    return () => invocation.cancel();
  }, []);

  return <div class="browser-renderer" ref={container} />;
}
