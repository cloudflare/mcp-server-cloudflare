import { z } from 'zod'

import { McpError, safeStatusCode } from './mcp-error'
import { cloudflareFetch } from './user-agent'

/** Maps known OAuth error codes to safe client-facing messages */
const SAFE_TOKEN_ERROR_MESSAGES: Record<string, string> = {
	invalid_grant: 'Authorization grant is invalid, expired, or revoked',
	invalid_client: 'Client authentication failed',
	invalid_request: 'Invalid token request',
	unauthorized_client: 'Client is not authorized for this grant type',
	unsupported_grant_type: 'Unsupported grant type',
	invalid_scope: 'Requested scope is invalid',
	access_denied: 'Access denied',
	temporarily_unavailable: 'Upstream token service unavailable',
}

function parseUpstreamOAuthErrorCode(body: string): string | undefined {
	try {
		const parsed: unknown = JSON.parse(body)
		if (
			parsed &&
			typeof parsed === 'object' &&
			'error' in parsed &&
			typeof parsed.error === 'string' &&
			parsed.error.length > 0
		) {
			return parsed.error
		}
	} catch {
		const formError = new URLSearchParams(body).get('error')
		if (formError) return formError
	}
	return undefined
}

function retryAfterHeader(headers?: Headers): Record<string, string> {
	const retryAfter = headers?.get('Retry-After')
	return retryAfter ? { 'Retry-After': retryAfter } : {}
}

function throwUpstreamTokenError(
	status: number,
	body: string,
	context: string,
	headers?: Headers
): never {
	const oauthErrorCode = parseUpstreamOAuthErrorCode(body)
	const truncatedBody = body.length > 500 ? body.slice(0, 500) + '...' : body
	const responseHeaders = retryAfterHeader(headers)

	if (status >= 400 && status < 500) {
		throw new McpError(
			SAFE_TOKEN_ERROR_MESSAGES[oauthErrorCode || ''] || context,
			safeStatusCode(status),
			{
				reportToSentry: false,
				internalMessage: `Upstream ${status}: ${truncatedBody}`,
				headers: responseHeaders,
				oauthErrorCode,
			}
		)
	}

	throw new McpError('Upstream token service unavailable', 502, {
		reportToSentry: true,
		internalMessage: `Upstream ${status}: ${truncatedBody}`,
		headers: responseHeaders,
		oauthErrorCode,
	})
}

async function fetchUpstreamTokenEndpoint(
	clientId: string,
	clientSecret: string,
	body: string
): Promise<Response> {
	try {
		return await cloudflareFetch('https://dash.cloudflare.com/oauth2/token', {
			method: 'POST',
			headers: {
				Authorization: `Basic ${btoa(`${clientId}:${clientSecret}`)}`,
				'Content-Type': 'application/x-www-form-urlencoded',
			},
			body,
		})
	} catch (error) {
		throw new McpError('Upstream token service unavailable', 502, {
			reportToSentry: true,
			internalMessage: `Upstream network error: ${error instanceof Error ? error.message : String(error)}`,
			cause: error instanceof Error ? error : undefined,
		})
	}
}

// Constants
const PKCE_CHARSET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~'
const RECOMMENDED_CODE_VERIFIER_LENGTH = 96
function base64urlEncode(value: string): string {
	let base64 = btoa(value)
	base64 = base64.replace(/\+/g, '-')
	base64 = base64.replace(/\//g, '_')
	base64 = base64.replace(/=/g, '')
	return base64
}

interface PKCECodes {
	codeChallenge: string
	codeVerifier: string
}
export async function generatePKCECodes(): Promise<PKCECodes> {
	const output = new Uint32Array(RECOMMENDED_CODE_VERIFIER_LENGTH)
	crypto.getRandomValues(output)
	const codeVerifier = base64urlEncode(
		Array.from(output)
			.map((num: number) => PKCE_CHARSET[num % PKCE_CHARSET.length])
			.join('')
	)
	const buffer = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(codeVerifier))
	const hash = new Uint8Array(buffer)
	let binary = ''
	const hashLength = hash.byteLength
	for (let i = 0; i < hashLength; i++) {
		binary += String.fromCharCode(hash[i])
	}
	const codeChallenge = base64urlEncode(binary) //btoa(binary);
	return { codeChallenge, codeVerifier }
}

function generateAuthUrl({
	client_id,
	redirect_uri,
	state,
	code_challenge,
	scopes,
}: {
	client_id: string
	redirect_uri: string
	code_challenge: string
	state: string
	scopes: Record<string, string>
}) {
	const params = new URLSearchParams({
		response_type: 'code',
		client_id,
		redirect_uri,
		state,
		code_challenge,
		code_challenge_method: 'S256',
		scope: Object.keys(scopes).join(' '),
	})

	const upstream = new URL(`https://dash.cloudflare.com/oauth2/auth?${params.toString()}`)
	return upstream.href
}

/**
 * Constructs the Cloudflare authorization URL.
 *
 * @param state - the opaque `state` from `beginUpstream()`, bound to the user's browser
 */
export async function getAuthorizationURL({
	client_id,
	redirect_uri,
	state,
	scopes,
	codeChallenge,
}: {
	client_id: string
	redirect_uri: string
	state: string
	scopes: Record<string, string>
	codeChallenge: string
}): Promise<{ authUrl: string }> {
	return {
		authUrl: generateAuthUrl({
			client_id,
			redirect_uri,
			state,
			code_challenge: codeChallenge,
			scopes,
		}),
	}
}

type AuthorizationToken = z.infer<typeof AuthorizationToken>
const AuthorizationToken = z.object({
	access_token: z.string(),
	expires_in: z.number(),
	refresh_token: z.string(),
	scope: z.string(),
	token_type: z.string(),
})
/**
 * Fetches an authorization token from Cloudflare.
 *
 * @param {Object} options
 * @param {string} options.client_id - The client ID of the application.
 * @param {string} options.client_secret - The client secret of the application.
 * @param {string} options.code - The authorization code.
 * @param {string} options.redirect_uri - The redirect URI of the application.
 *
 * @returns {Promise<[string, null] | [null, Response]>} A promise that resolves to an array containing the access token or an error response.
 */
export async function getAuthToken({
	client_id,
	client_secret,
	redirect_uri,
	code_verifier,
	code,
}: {
	client_id: string
	client_secret: string
	redirect_uri: string
	code_verifier: string
	code: string
}): Promise<AuthorizationToken> {
	if (!code) {
		throw new McpError('Missing code', 400)
	}

	const params = new URLSearchParams({
		grant_type: 'authorization_code',
		client_id,
		redirect_uri,
		code,
		code_verifier,
	}).toString()
	const resp = await fetchUpstreamTokenEndpoint(client_id, client_secret, params)

	if (!resp.ok) {
		throwUpstreamTokenError(resp.status, await resp.text(), 'Token exchange failed', resp.headers)
	}

	return AuthorizationToken.parse(await resp.json())
}

export async function refreshAuthToken({
	client_id,
	client_secret,
	refresh_token,
}: {
	client_id: string
	client_secret: string
	refresh_token: string
}): Promise<AuthorizationToken> {
	const params = new URLSearchParams({
		grant_type: 'refresh_token',
		client_id,
		refresh_token,
	})

	const resp = await fetchUpstreamTokenEndpoint(client_id, client_secret, params.toString())
	if (!resp.ok) {
		throwUpstreamTokenError(resp.status, await resp.text(), 'Token refresh failed', resp.headers)
	}

	return AuthorizationToken.parse(await resp.json())
}
