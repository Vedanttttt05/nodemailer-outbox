import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import type { AttachmentInput } from './types.ts';

/** What is stored: where the file is and what it looked like, never the file itself. */
export interface SavedAttachment {
  path: string;
  filename: string;
  contentType: string | null;
  cid: string | null;
  size: number;
  sha256: string;
}

export interface LoadedAttachment extends SavedAttachment {
  content: Buffer;
}

export function describeAttachment(input: AttachmentInput): Omit<SavedAttachment, 'size' | 'sha256'> {
  const path = resolve(input.path);
  return {
    path,
    filename: input.filename ?? basename(path),
    contentType: input.contentType ?? null,
    cid: input.cid ?? null,
  };
}

/** Reads the file in chunks, so queueing a large file does not load all of it into memory. */
export async function fingerprint(path: string): Promise<{ size: number; sha256: string }> {
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of createReadStream(path) as AsyncIterable<Buffer>) {
    hash.update(chunk);
    size += chunk.length;
  }
  return { size, sha256: hash.digest('hex') };
}

/**
 * Loads the files for sending. The bytes that are checked here are the bytes that go out,
 * so a change after the check can't slip through. Throws with a reason the owner can act on.
 */
export async function loadAttachments(saved: SavedAttachment[]): Promise<LoadedAttachment[]> {
  const loaded: LoadedAttachment[] = [];
  for (const attachment of saved) {
    let content: Buffer;
    try {
      content = await readFile(attachment.path);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const reason = code === 'ENOENT' ? 'is missing' : `can't be read (${code ?? String(error)})`;
      throw new Error(`Attachment ${attachment.path} ${reason}`);
    }
    if (content.length !== attachment.size || createHash('sha256').update(content).digest('hex') !== attachment.sha256) {
      throw new Error(`Attachment ${attachment.path} has changed since the email was queued`);
    }
    loaded.push({ ...attachment, content });
  }
  return loaded;
}
