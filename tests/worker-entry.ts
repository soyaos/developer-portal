export { MoonRelay } from "../src/lib/moon-relay";

export default {
  fetch(): Response {
    return new Response("test worker");
  },
};
