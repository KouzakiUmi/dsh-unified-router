// MiniMax Code China only. Account sign-in and first-party operations run in a dedicated official CLI profile.
// Never use Open Platform or Token Plan API keys as a substitute for Code credits.
import { loginMiniMaxCode } from './minimax-code-login.js'
import { minimaxCodeCheckin } from './minimax-code-checkin.js'
import { fetchModels, isKnownModelWindow } from './minimax-code-models.js'
import { createMiniMaxTransport } from './minimax-code-transport.js'
import { MINIMAX_CODE_SETUP_NOTICE, releaseMiniMaxProfile, sanitizeMiniMaxProfile } from './minimax-code-profile.js'

export const minimaxCodeSpec = Object.freeze({
  id: 'minimax-code', title: 'MiniMax Code', authMethods: ['browser'], setupNotice: MINIMAX_CODE_SETUP_NOTICE,
  // Catalog is anonymous and describes the product, not this account's rights or payment source.
  fallbackModels: [], publicCatalog: true, acceptEmptyCatalog: true, catalogCacheRevision: 'code-cn-v1', fetchModels,
  protocol: 'openai-completions', baseUrl: 'https://mcode.invalid/v1', createTransport: createMiniMaxTransport,
  lockModelSelection: true, isKnownModelWindow, retryRateLimited: false, retryModelCall: false,
  sanitizeCredential: sanitizeMiniMaxProfile, credentialResourceKey: value => sanitizeMiniMaxProfile(value)?.profileId,
  releaseCredential: releaseMiniMaxProfile, loginWithBrowser: loginMiniMaxCode, checkin: minimaxCodeCheckin,
})
