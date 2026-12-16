import type { CfPagesContext } from '../../_lib/cf-ai'
import { jsonResp } from '../../_lib/cf-ai'
import { getAiProfileStatus } from '../../_lib/ai-profile'

export const onRequestGet = async ({ env }: CfPagesContext): Promise<Response> => jsonResp(getAiProfileStatus(env))
