import { openBridge } from './bridge'
import { parseConnector, STAGING_BRIDGE } from './connector'
import { loadDeepFaceRequest, type DeepFaceRequest } from './deep-face-request'
import { currentProtocolEnvironment } from './environment'
import { loadIDKitRequest, type IDKitRequest } from './idkit-request'

export type IncomingRequest = IDKitRequest | DeepFaceRequest

export async function routeRequest(
	href: string,
	signal: AbortSignal,
	progress: (message: string) => void
): Promise<IncomingRequest | null> {
	const environment = currentProtocolEnvironment()
	const connector = parseConnector(href)
	if (!connector) return null

	// Bridge reads are single-use. Keep DeepFace validation on staging until we can answer.
	if (connector.type === 'deepface' && (environment !== 'staging' || connector.bridgeUrl !== STAGING_BRIDGE))
		throw new Error('DeepFace requests require the staging authenticator and staging bridge.')

	progress('Fetching the encrypted request from the World ID bridge…')
	const bridge = await openBridge(connector, signal)
	progress('Request decrypted. Checking metadata and signature…')
	switch (connector.type) {
		case 'wld':
			return loadIDKitRequest(bridge, connector.returnUrl, environment, signal)
		case 'deepface':
			return loadDeepFaceRequest(bridge.json, environment, signal)
	}
}
