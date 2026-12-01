import type { Action } from '@asl/engine';

/** A short phrase for the status line: what the computer just did. */
export function captionFor(action: Action): string {
  switch (action.type) {
    case 'endPhase':
      return 'ended the phase';
    case 'defPass':
      return 'held its fire';
    case 'move.start':
    case 'move.step':
    case 'vmove.start':
      return 'moved';
    case 'move.end':
      return 'stopped moving';
    case 'fire':
    case 'defFire':
    case 'fire.ordnance':
    case 'defFire.ordnance':
      return 'fired';
    case 'advance':
      return 'advanced';
    default:
      return action.type;
  }
}
