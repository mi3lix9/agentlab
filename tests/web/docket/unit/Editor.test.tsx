import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import type { Board as DocketBoard } from '@agentlab/core/docket';
import { Editor, type Upload } from '@/features/docket/components/Editor';

// The editor's files: picked, pasted or dropped, each holds its place in the text while it uploads, with its progress
// shown, and its Markdown takes the place once it is in; a refused one says why and leaves the text as it was.

const D = {
  board: { id: 'b1' },
  members: [],
  companions: [],
  me: { email: 'me@example.com', handle: 'me', name: 'Me', agents: [] },
} as unknown as DocketBoard;

const png = (name = 'shot.png') => new File([new Uint8Array([137, 80, 78, 71])], name, { type: 'image/png' });

/** An upload the test answers itself: its progress, then its Markdown or a refusal. */
function pending() {
  const calls: {
    file: File;
    progress: (n: number) => void;
    done: (md: string) => void;
    fail: (why: string) => void;
  }[] = [];
  const upload: Upload = (file, progress) =>
    new Promise((resolve, reject) => {
      calls.push({
        file,
        progress,
        done: (markdown) => {
          resolve({ markdown });
        },
        fail: (why) => {
          reject(new Error(why));
        },
      });
    });
  return { upload, calls };
}

function Harness({ upload, start = 'Look:' }: { upload: Upload; start?: string }) {
  const [value, setValue] = useState(start);
  return <Editor d={D} value={value} onChange={setValue} label="Comment" upload={upload} />;
}

const box = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Comment' });

describe('Editor files', () => {
  it('uploads a picked file with its progress, its place held until its Markdown takes it', async () => {
    const { upload, calls } = pending();
    const { container } = render(<Harness upload={upload} />);
    expect(screen.getByRole('button', { name: 'Attach an image or a PDF' })).toBeTruthy();
    const picker = container.querySelector<HTMLInputElement>('input[type="file"]');
    if (!picker) throw new Error('no file picker');
    await userEvent.upload(picker, png());
    expect(calls).toHaveLength(1);
    expect(box().value).toMatch(/^Look:\n!\[Uploading shot\.png…\]\(#[0-9a-f]{8}\)$/);
    act(() => {
      calls[0]?.progress(0.42);
    });
    expect(screen.getByRole('progressbar', { name: 'Uploading shot.png' }).getAttribute('aria-valuenow')).toBe('42');
    await act(async () => {
      calls[0]?.done('![shot.png](/api/docket/attachment?id=ab12)');
      await Promise.resolve();
    });
    expect(box().value).toBe('Look:\n![shot.png](/api/docket/attachment?id=ab12)');
    expect(screen.queryByRole('progressbar')).toBeNull();
  });

  it('uploads a pasted image and a dropped file; a refusal says why and takes its place away', async () => {
    const { upload, calls } = pending();
    const { container } = render(<Harness upload={upload} start="" />);
    fireEvent.paste(box(), { clipboardData: { files: [png('pasted.png')], getData: () => '' } });
    const frame = container.firstElementChild;
    if (!frame) throw new Error('no editor');
    fireEvent.drop(frame, { dataTransfer: { files: [png('dropped.pdf')], types: ['Files'] } });
    expect(calls.map((c) => c.file.name)).toEqual(['pasted.png', 'dropped.pdf']);
    await act(async () => {
      calls[1]?.fail('Only images (PNG, JPEG, GIF, WebP, AVIF, HEIC) and PDFs can be attached.');
      calls[0]?.done('![pasted.png](/api/docket/attachment?id=cd34)');
      await Promise.resolve();
    });
    expect(box().value).toBe('![pasted.png](/api/docket/attachment?id=cd34)');
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('Couldn’t attach dropped.pdf: Only images');
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss the error about dropped.pdf' }));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('says a file over 10 MB is too large without sending it', async () => {
    const { upload, calls } = pending();
    const { container } = render(<Harness upload={upload} />);
    const big = png('huge.png');
    Object.defineProperty(big, 'size', { value: 10 * 1024 * 1024 + 1 });
    const picker = container.querySelector<HTMLInputElement>('input[type="file"]');
    if (!picker) throw new Error('no file picker');
    await userEvent.upload(picker, big);
    expect(calls).toHaveLength(0);
    expect(box().value).toBe('Look:');
    expect(screen.getByRole('alert').textContent).toContain('Couldn’t attach huge.png: A file is at most 10 MB.');
  });

  it('offers no files without an upload', () => {
    const { container } = render(<Editor d={D} value="" onChange={() => undefined} label="Comment" />);
    expect(container.querySelector('input[type="file"]')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Attach an image or a PDF' })).toBeNull();
  });
});
