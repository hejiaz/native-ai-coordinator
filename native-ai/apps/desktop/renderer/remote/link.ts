import type { NativeAIAPI } from '../../shared/contracts.ts';
import { type Away, awayOf } from './http-transport.ts';

/** Whether the desktop answered the phone's last request, and if it did, whether it refused this phone here. */
export type Link = 'live' | Away;

/** The same seam, telling `onLink` after each read and command what its outcome says; it changes nothing it passes. */
export function watchLink(api: NativeAIAPI, onLink: (link: Link) => void): NativeAIAPI {
  const watch = <T>(call: Promise<T>): Promise<T> => call.then((result) => {
    onLink('live');
    return result;
  }, (error: unknown) => {
    onLink(awayOf(error) ?? 'live');
    throw error;
  });
  return {
    ...api,
    read: ((request: Parameters<NativeAIAPI['read']>[0]) => watch(api.read(request))) as NativeAIAPI['read'],
    command: ((request: Parameters<NativeAIAPI['command']>[0]) => watch(api.command(request))) as
      NativeAIAPI['command'],
  };
}
