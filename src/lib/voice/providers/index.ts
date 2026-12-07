import type { VoiceProviderId } from "../constants";
import { blandProvider } from "./bland";
import { elevenlabsProvider } from "./elevenlabs";
import { retellProvider } from "./retell";
import { simulatedProvider } from "./simulated";
import { twilioProvider } from "./twilio";
import type { VoiceProvider } from "./types";
import { ultravoxProvider } from "./ultravox";
import { vapiProvider } from "./vapi";

// The one place a provider id becomes an adapter. Typed as a full Record over
// VoiceProviderId, so adding an id to VOICE_PROVIDER_IDS without writing its
// adapter fails to compile instead of failing on the first call.
const PROVIDERS: Record<VoiceProviderId, VoiceProvider> = {
  twilio: twilioProvider,
  vapi: vapiProvider,
  retell: retellProvider,
  elevenlabs: elevenlabsProvider,
  ultravox: ultravoxProvider,
  bland: blandProvider,
  simulated: simulatedProvider,
};

export function getVoiceProvider(id: VoiceProviderId): VoiceProvider {
  return PROVIDERS[id];
}
