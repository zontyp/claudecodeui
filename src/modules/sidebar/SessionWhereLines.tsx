import type { ReactNode } from 'react';
import { Server } from 'lucide-react';

type SessionWhereLinesProps = {
  /** The machine the session lives on (a hub labels every row once it lists more than one). */
  machineName?: string;
  /** The folder the session was started in, shown in full. */
  path?: string | null;
  /** Optional item kept on the machine line's right edge, e.g. the message count. */
  trailing?: ReactNode;
};

/**
 * PekChat: the two lines under a session's title in the sidebar — which machine
 * it is on, then the full folder it was started in. Used by the Projects rows and
 * the Conversations rows so both answer "where is this session?" the same way.
 * A long path is cut from the START, so the folder name at its end stays visible;
 * hovering shows the whole path.
 */
export default function SessionWhereLines({ machineName, path, trailing }: SessionWhereLinesProps) {
  if (!machineName && !path && !trailing) {
    return null;
  }

  return (
    <div className="mt-0.5 min-w-0 space-y-0.5">
      {(machineName || trailing) && (
        <div className="flex min-w-0 items-center gap-1.5">
          {machineName && (
            <span className="flex min-w-0 items-center gap-1 text-[11px] leading-4 text-muted-foreground" title={machineName}>
              <Server className="h-3 w-3 flex-shrink-0" aria-hidden />
              <span className="truncate">{machineName}</span>
            </span>
          )}
          {trailing && <span className="ml-auto flex flex-shrink-0 items-center">{trailing}</span>}
        </div>
      )}
      {path && (
        // rtl + <bdi>: the ellipsis lands on the left, the path itself still reads left to right
        <div
          className="truncate font-mono text-[10px] leading-4 text-muted-foreground/80"
          style={{ direction: 'rtl', textAlign: 'left' }}
          title={path}
        >
          <bdi>{path}</bdi>
        </div>
      )}
    </div>
  );
}
