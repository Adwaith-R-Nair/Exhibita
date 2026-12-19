// react-test-renderer is only in node_modules as a transitive dependency and has no bundled types.
// Add it (and @types/react-test-renderer) to devDependencies, then delete this file.
declare module 'react-test-renderer' {
  import type { ReactElement } from 'react';
  export interface ReactTestInstance {
    type: unknown;
    props: Record<string, any>;
    parent: ReactTestInstance | null;
    children: (ReactTestInstance | string)[];
    findAll(predicate: (n: ReactTestInstance) => boolean, options?: { deep?: boolean }): ReactTestInstance[];
    findAllByType(type: unknown): ReactTestInstance[];
  }
  export interface ReactTestRenderer {
    root: ReactTestInstance;
    toJSON(): unknown;
    unmount(): void;
  }
  export function create(element: ReactElement): ReactTestRenderer;
  export function act(callback: () => unknown): Promise<void> & void;
}
