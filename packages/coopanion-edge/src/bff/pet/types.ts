import type { IncomingMessage } from 'node:http';
import type { EdgeBffOptions } from '../bff.ts';
import type { RemoteCoreClient } from '../http/remote-client.ts';

export interface PetRouteContext {
  readonly opts: EdgeBffOptions;
  readonly remoteClient: RemoteCoreClient;
  readonly isKnownOffline: () => boolean;
  readonly getLocalCapabilities: () => Record<string, boolean>;
  readonly mergeCapabilities: (remoteCaps: unknown) => Record<string, boolean>;
  readonly resolveLanguageHeader: (req?: IncomingMessage) => string | undefined;
  readonly readLogs: (tailLines?: number) => string[];
}
