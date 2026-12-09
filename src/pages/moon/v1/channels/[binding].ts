import type { APIRoute } from "astro";
import { handleChannelChat } from "../../../../lib/channel-chat";
import { runtimeEnv } from "../../../../lib/runtime-env";

export const POST: APIRoute = ({request, locals, params}) =>
  handleChannelChat(runtimeEnv(), request, params.binding ?? "", locals.cfContext);
