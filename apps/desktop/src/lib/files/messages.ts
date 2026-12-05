import { FILE_TEXT_MAX, FILES_ERRORS, type FileBlame } from '@threadgarden/protocol';
import { notSupportedText } from '../service/client';
import { UNREACHABLE, type FileProblem } from './file-doc.svelte';
import { sizeText } from './paths';

/** What a file or diff tab says when the file can't be read, in the app's words. */
export const fileProblemText = (p: FileProblem, machineName: string): string => {
  switch (p.code) {
    case FILES_ERRORS.tooLarge:
      return `This file is too large to open here (over ${sizeText(FILE_TEXT_MAX)}).`;
    case FILES_ERRORS.notFound:
      return "This file isn't there anymore.";
    case FILES_ERRORS.notAFile:
      return "This isn't a file.";
    case FILES_ERRORS.outsideProject:
      return "This file is outside the chat's folder.";
    case FILES_ERRORS.permission:
      return "Threadgarden isn't allowed to read this file.";
    case FILES_ERRORS.noProject:
      return 'This chat has no folder to show.';
    case 'METHOD_NOT_FOUND':
      return notSupportedText(machineName);
    case UNREACHABLE:
    case 'DISCONNECTED':
      return `${machineName} isn't connected.`;
    default:
      return p.message;
  }
};

/** Why a save didn't go through, in the app's words (after "Not saved: "). */
export const saveProblemText = (p: FileProblem, machineName: string): string => {
  switch (p.code) {
    case 'METHOD_NOT_FOUND':
      return notSupportedText(machineName);
    case UNREACHABLE:
    case 'DISCONNECTED':
      return `${machineName} isn't connected.`;
    default:
      return p.message;
  }
};

/** Why a file tab's Blame toggle is off (its tooltip), in the app's words; null: it isn't. */
export const noBlameText = (
  o: { supported: boolean; noBlame?: FileBlame['noBlame']; problem: string | null },
  machineName: string,
): string | null => {
  if (!o.supported) return `Update Threadgarden on ${machineName} for blame`;
  switch (o.noBlame) {
    case 'not-repo':
      return "No blame: this file isn't in a git repo";
    case 'untracked':
      return "No blame: git doesn't track this file";
    case 'binary':
      return "No blame: this file isn't text";
    case 'too-large':
      return 'No blame: this file is too large';
  }
  return o.problem === null ? null : `No blame: ${o.problem}`;
};
