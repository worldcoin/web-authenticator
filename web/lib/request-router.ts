import { openBridge } from './bridge'
import { parseConnector } from './connector'
import { STAGING_BRIDGE } from '../schemas/connector'
import { currentProtocolEnvironment } from './environment'
import { loadIDKitRequest, type IDKitRequest } from './idkit-request'

export type RequestRoute = IDKitRequest | { type: 'deepface' }

export async function routeRequest(
	href: string,
	signal: AbortSignal,
	onIDKit: () => void
): Promise<RequestRoute | null> {
	const environment = currentProtocolEnvironment()
	const connector = parseConnector(href)
	if (!connector) return null

	switch (connector.type) {
		case 'deepface':
			// Bridge reads are single-use. Leave the request available for a supported client.
			if (environment !== 'staging' || connector.bridgeUrl !== STAGING_BRIDGE)
				throw new Error('DeepFace requests require the staging authenticator and staging bridge.')
			return { type: 'deepface' }
		case 'wld': {
			onIDKit()
			const bridge = await openBridge(connector, signal)
			return loadIDKitRequest(bridge, connector.returnUrl, environment, signal)
		}
	}
}
