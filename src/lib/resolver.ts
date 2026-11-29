// A Resolver whose functions return failures as data (core/resolver-result), so the page gets the full
// message instead of Forge's truncated one. Errors are still logged.

import Resolver from '@forge/resolver';
import { toFailure } from '../core/resolver-result';

type Define = Resolver['define'];
type Handler = Parameters<Define>[1];

export function createResolver() {
  const resolver = new Resolver();
  return {
    define(key: string, handler: Handler) {
      resolver.define(key, async (request) => {
        try {
          return await handler(request);
        } catch (e) {
          console.error(`Resolver ${key} failed:`, e);
          return toFailure(e);
        }
      });
    },
    getDefinitions: () => resolver.getDefinitions(),
  };
}
