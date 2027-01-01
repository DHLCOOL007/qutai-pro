import { agentWebViewHostView, type AgentWebViewHostProps } from './agentWebViewNative';
import { parseEvent } from './agentWebViewContract';

// Resolved once at module scope (null where the native module is
// unavailable; the resolver itself never throws).
const Host = agentWebViewHostView();

/**
 * Hosts an agent session's dedicated web view (the Agent Tab renders this
 * in Checkpoint 2B). Renders nothing where the native module is
 * unavailable. The session outlives the host: unmounting detaches the web
 * view without destroying the session.
 */
export function AgentWebViewHost(props: AgentWebViewHostProps) {
  if (!Host) return null;
  const { onAgentWebViewEvent, ...rest } = props;
  return (
    <Host
      {...rest}
      onAgentWebViewEvent={
        onAgentWebViewEvent
          ? (event) => {
              const parsed = parseEvent(event.nativeEvent);
              if (parsed) onAgentWebViewEvent({ nativeEvent: parsed });
            }
          : undefined
      }
    />
  );
}
