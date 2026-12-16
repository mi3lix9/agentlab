import * as ds from '#packages/ui/src/index.ts';
import { copyText } from '@/shared/hooks/act';

test('where the Clipboard API is refused, copying falls back to select-and-copy', async () => {
  const said = vi.spyOn(ds, 'say').mockReturnValue('');
  vi.stubGlobal('navigator', { clipboard: { writeText: () => Promise.reject(new Error('NotAllowedError')) } });
  const copied: string[] = [];
  const original = Object.getOwnPropertyDescriptor(document, 'execCommand');
  Object.defineProperty(document, 'execCommand', {
    configurable: true,
    value: (command: string) => {
      copied.push(`${command}:${document.querySelector('textarea')?.value ?? ''}`);
      return true;
    },
  });
  try {
    await copyText('https://example.test/pair', 'Link copied');
  } finally {
    if (original) Object.defineProperty(document, 'execCommand', original);
    else Reflect.deleteProperty(document, 'execCommand');
  }
  expect(copied).toEqual(['copy:https://example.test/pair']);
  expect(said).toHaveBeenCalledWith('Link copied');
  expect(document.querySelector('textarea')).toBeNull();
});
