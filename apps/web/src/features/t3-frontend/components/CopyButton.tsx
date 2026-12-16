import { useEffect, useState } from 'react';
import { Button } from '@agentlab/ui';
import { copyText } from '@/shared/hooks/act';

const COPIED_MS = 1800;

/** Copy for one value: reads "Copied" for a moment once it is on the clipboard. `label` names what it copies. */
export function CopyButton({ text, label, said }: { text: string; label: string; said: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => {
      setCopied(false);
    }, COPIED_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [copied]);
  return (
    <Button
      variant={copied ? 'tinted' : 'gray'}
      size="sm"
      aria-label={copied ? `${label}: copied` : label}
      onClick={() => {
        void copyText(text, said).then(setCopied);
      }}
    >
      {copied ? 'Copied' : 'Copy'}
    </Button>
  );
}
