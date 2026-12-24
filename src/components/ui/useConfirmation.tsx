'use client';

import { useId, useLayoutEffect, useState } from 'react';
import { Presence, showDialog } from './Presence';

interface Request {
  action: string;
  message: string;
  destructive: boolean;
  resolve: (accepted: boolean) => void;
}

export function useConfirmation(scope?: string | null) {
  const id = useId();
  const [request, setRequest] = useState<Request | null>(null);

  useLayoutEffect(() => {
    setRequest(null);
  }, [scope]);
  useLayoutEffect(() => () => request?.resolve(false), [request]);

  function ask(action: string, message: string, destructive = false) {
    return new Promise<boolean>(resolve => setRequest({ action, message, destructive, resolve }));
  }

  function finish(accepted: boolean) {
    request?.resolve(accepted);
    setRequest(null);
  }

  const confirmation = (
    <Presence>
      {request && (
        <dialog ref={showDialog} aria-labelledby={id} aria-describedby={id + '-message'}
          onCancel={event => { event.preventDefault(); finish(false); }}
          onKeyDown={event => event.stopPropagation()}
          className="ui-dialog fixed inset-0 m-auto max-h-[90dvh] w-[min(26rem,calc(100%-2rem))] overflow-y-auto bg-white p-6 text-left text-stone-900 backdrop:bg-stone-950/40">
          <h2 id={id} className="text-lg font-bold">{request.action}?</h2>
          <p id={id + '-message'} className="mt-2 text-sm leading-relaxed wrap-anywhere text-stone-600">{request.message}</p>
          <div className="mt-6 flex flex-wrap justify-end gap-2">
            <button type="button" autoFocus onClick={() => finish(false)}
              className="brick-btn-soft rounded-full px-4 py-2.5 text-sm font-semibold">Cancel</button>
            <button type="button" onClick={() => finish(true)}
              className={`rounded-full px-4 py-2.5 text-sm font-semibold text-white ${request.destructive ? 'bg-red-700 hover:bg-red-800' : 'brick-btn-dark'}`}>
              {request.action}
            </button>
          </div>
        </dialog>
      )}
    </Presence>
  );
  return { ask, confirmation };
}
