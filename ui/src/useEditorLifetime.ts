import { useLayoutEffect, useRef } from 'react';

// Writes can finish after a purpose change, a revoked grant or a different
// selection. Only the originating editor can update the workspace or advance.
export function useEditorLifetime() {
  const live = useRef(false);
  useLayoutEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  return live;
}
