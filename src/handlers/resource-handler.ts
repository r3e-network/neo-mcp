import { McpServer, ReadResourceCallback, ResourceTemplate } from '@modelcontextprotocol/server';
import { withExplorerSignal } from '../contracts/explorer-read';
import { NeoService } from '../services/neo-service';
import { NetworkMode } from '../config';
import { logger } from '../utils/logger';
import { chargeClientRateLimit } from '../utils/client-rate-limit';
import { validateInteger } from '../utils/validation';

type ResourceServer = Pick<McpServer, 'registerResource'>;
type ResourceNeoService = Pick<NeoService, 'getBlockchainInfo' | 'getBlock'>;

export interface ResourceHandlerDependencies {
  networkMode: NetworkMode;
  getNeoService(networkParam?: string): Promise<ResourceNeoService>;
  publicReads?: object;
  /**
   * Per-client scope object (the server instance's `neoServices` Map) that keys
   * the rate-limit bucket, so resource reads share the same client bucket as
   * tool calls instead of a process-wide one. Omitted only by
   * isolation tests, which then share the fallback bucket.
   */
  rateLimitScope?: object;
}

function createJsonResponse(uri: URL, payload: unknown) {
  return {
    contents: [
      {
        uri: uri.href,
        mimeType: 'application/json',
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}

export function setupResourceHandlers(
  server: ResourceServer,
  { networkMode, getNeoService, rateLimitScope, publicReads }: ResourceHandlerDependencies,
) {
  logger.debug('Setting up resource handlers...');

  // Charge this client's bucket (keyed by `rateLimitScope`), not a shared
  // process-wide one, so one client's resource reads cannot starve another's.
  const limitResourceRequest = () => chargeClientRateLimit(rateLimitScope);
  const readStatus = (network?: string): ReadResourceCallback => async (uri, context) => {
    limitResourceRequest();
    const service = await (network ? getNeoService(network) : getNeoService());
    const info = await withExplorerSignal(context?.mcpReq?.signal, () => service.getBlockchainInfo(publicReads));
    return createJsonResponse(uri, info);
  };

  server.registerResource(
    'neo-network-status',
    'neo://network/status',
    { description: 'Network status for the default configured Neo network.' },
    readStatus(),
  );

  if (networkMode === NetworkMode.MAINNET_ONLY || networkMode === NetworkMode.BOTH) {
    server.registerResource(
      'neo-mainnet-status',
      'neo://mainnet/status',
      { description: 'Network status snapshot for Neo mainnet.' },
      readStatus('mainnet'),
    );
  }

  if (networkMode === NetworkMode.TESTNET_ONLY || networkMode === NetworkMode.BOTH) {
    server.registerResource(
      'neo-testnet-status',
      'neo://testnet/status',
      { description: 'Network status snapshot for Neo testnet.' },
      readStatus('testnet'),
    );
  }

  server.registerResource(
    'neo-block',
    new ResourceTemplate('neo://block/{height}', { list: undefined }),
    { description: 'Read block details by height on the default configured network.' },
    async (uri, { height }) => {
      limitResourceRequest();
      const neoService = await getNeoService();
      const parsedHeight = Array.isArray(height) ? height[0] : height;
      const blockHeight = validateInteger(parsedHeight as string | number);
      const block = await neoService.getBlock(blockHeight);
      return createJsonResponse(uri, block);
    },
  );

  logger.info('Resources set up successfully');
}
