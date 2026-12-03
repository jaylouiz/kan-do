import { defineEventHandler } from 'h3'
import { getTokenFromEvent, handleNotionError } from '~/server/utils/apiError'
import { isNotionStubEnabled, stubFailureStatus, stubLatencyMs, stubTokenFailureError } from '~/server/utils/notionStub'

/**
 * Lets E2E specs and agents exercise Notion error paths without a real failure:
 * a stub token with `fail=<status>` fails every `/api/notion/*` request.
 * See `stubFailureStatus` in `server/utils/notionStub.ts`; a `data=recorded` token fails with Notion's recorded code and message.
 * A `latency=<preset|ms>` option (#982) delays the answer first, so loading and sync states can be seen, screenshotted
 * and tested; a failing request fails after the delay, like a slow real error.
 */
export default defineEventHandler(async (event) => {
  if (!event.path.startsWith('/api/notion/')) return
  const token = getTokenFromEvent(event)
  if (!token || !isNotionStubEnabled(token)) return
  const delay = stubLatencyMs(token)
  if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay))
  const status = stubFailureStatus(token)
  if (status !== null) handleNotionError(stubTokenFailureError(token, status), event)
})
