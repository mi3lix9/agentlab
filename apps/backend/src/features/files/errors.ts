// What files refuse: no such file (or one the person may not know of), too little access, a file that can't be taken, one
// too large, one of a type that is not kept, and Linear's upload host not answering.
/* oxlint-disable unicorn/throw-new-error -- Schema.TaggedError<Self>() makes a class, it throws nothing */
import { Schema } from 'effect';

export class FileNotFound extends Schema.TaggedError<FileNotFound>()('FileNotFound', { message: Schema.String }) {}

export class FileForbidden extends Schema.TaggedError<FileForbidden>()('FileForbidden', { message: Schema.String }) {}

export class FileRefused extends Schema.TaggedError<FileRefused>()('FileRefused', { message: Schema.String }) {}

export class FileTooLarge extends Schema.TaggedError<FileTooLarge>()('FileTooLarge', { message: Schema.String }) {}

// An upload that is neither an image nor a PDF (415).
export class FileUnsupported extends Schema.TaggedError<FileUnsupported>()('FileUnsupported', {
  message: Schema.String,
}) {}

export class FileUnreachable extends Schema.TaggedError<FileUnreachable>()('FileUnreachable', {
  message: Schema.String,
}) {}
