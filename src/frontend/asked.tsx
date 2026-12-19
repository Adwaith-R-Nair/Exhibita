// What a page knows about one read or one action. Each has its own, so a later one that starts, fails or succeeds
// never changes what the page says about another.

import React, { useRef, useState } from 'react';
import { Button, Inline, SectionMessage, Stack, Text } from '@forge/react';
import { NoAnswerError } from './call';

export const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

export interface Read<T> {
  /** The last answer. A read that fails later leaves it, so ask `error` whether it may be old. */
  data: T | null;
  /** Why the last read failed. It stays while that is tried again, until there is an answer. */
  error: string | null;
  loading: boolean;
  reload: () => Promise<void>;
  /** What an action's own answer said, which is newer than any read still on its way. */
  set: (data: T | null) => void;
}

/** Reads can overlap: only the last one asked for counts, so an older answer never replaces a newer one. */
export function useRead<T>(ask: () => Promise<T>): Read<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const latest = useRef(0);
  const settle = (next: T | null) => {
    setData(next);
    setError(null);
    setLoading(false);
  };
  return {
    data,
    error,
    loading,
    reload: async () => {
      const mine = ++latest.current;
      setLoading(true);
      try {
        const next = await ask();
        if (mine === latest.current) settle(next);
      } catch (e) {
        if (mine !== latest.current) return;
        setError(messageOf(e));
        setLoading(false);
      }
    },
    set: (next) => {
      latest.current += 1;
      settle(next);
    },
  };
}

export interface Action {
  busy: boolean;
  error: string | null;
  /** The server gave no answer, so what was asked may have been done all the same. */
  unsure: boolean;
  /** Does nothing while a run is still going, so a double press is one press. */
  run: (work: () => Promise<void>) => Promise<void>;
  clear: () => void;
}

export function useAction(): Action {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<{ error: string; unsure: boolean } | null>(null);
  const going = useRef(false);
  return {
    busy,
    error: failure?.error ?? null,
    unsure: !!failure?.unsure,
    run: async (work) => {
      if (going.current) return;
      going.current = true;
      setBusy(true);
      setFailure(null);
      try {
        await work();
      } catch (e) {
        setFailure({ error: messageOf(e), unsure: e instanceof NoAnswerError });
      } finally {
        going.current = false;
        setBusy(false);
      }
    },
    clear: () => setFailure(null),
  };
}

/** A read that failed, with its own way to try again. Nothing while it has not. */
export function ReadFailed({ read, title, text = (error) => error, appearance = 'error', isDisabled = false, onRetry = () => void read.reload() }: { read: Pick<Read<unknown>, 'error' | 'loading' | 'reload'>; title: string; text?: (error: string) => string; appearance?: 'error' | 'warning'; isDisabled?: boolean; onRetry?: () => void }) {
  if (!read.error) return null;
  return (
    <SectionMessage appearance={appearance} title={title}>
      <Stack space="space.100">
        <Text>{text(read.error)}</Text>
        <Inline>
          <Button isDisabled={read.loading || isDisabled} onClick={onRetry}>
            {read.loading ? 'Trying again…' : 'Try again'}
          </Button>
        </Inline>
      </Stack>
    </SectionMessage>
  );
}
