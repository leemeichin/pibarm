import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import registerMarionetteIntegration from "../lib/marionette-integration.js";

export default function marionette(pi: ExtensionAPI) {
  registerMarionetteIntegration(pi);
}
