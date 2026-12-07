import type { EndpointUnavailable, NativeAdapter } from '@native-ai/endpoint';

export function isUnavailable(value: NativeAdapter | EndpointUnavailable): value is EndpointUnavailable {
  return 'status' in value;
}
