import type { BatchImportState } from '../../../shared/batchDtos';

interface ImportPhase { title: string; explanation: string }

// Interrupted and finished imports have their own recovery actions or result summaries.
export const importPhases: Partial<Record<BatchImportState, ImportPhase>> = {
  queued: {
    title: 'Queued',
    explanation: 'This batch is waiting for an import slot. Studio processes one ZIP at a time.',
  },
  hashing: {
    title: 'Checking the saved ZIP',
    explanation: 'Studio compares checksums to confirm the saved file matches the ZIP you uploaded.',
  },
  inventory: {
    title: 'Scanning the ZIP',
    explanation: 'Studio counts files and folders and checks their names, paths and sizes before unpacking anything.',
  },
  waiting_capacity: {
    title: 'Waiting for storage',
    explanation: 'Studio needs enough storage space for the unpacked files. It will try again automatically.',
  },
  streaming: {
    title: 'Reading files from the ZIP',
    explanation: 'Studio reads one entry at a time, skips folders and unpacks supported files for validation.',
  },
  validating: {
    title: 'Validating files',
    explanation: 'Studio checks each image’s format and dimensions, then tries to decode every pixel to catch damaged files. Face and person detection happen later in Analyse.',
  },
  publishing: {
    title: 'Saving originals',
    explanation: 'Studio saves the originals that passed validation in your private library and finishes the import report.',
  },
  cancel_requested: {
    title: 'Cancelling import',
    explanation: 'Studio stops the import workers and clears temporary files. The uploaded ZIP stays on the server.',
  },
};
