import { useNotesStore } from '../notes/useNotesStore';
import { useRecordingStore } from '../ring/store/useRecordingStore';
import { recordingKey } from '../ring/recordingIdentity';

// Earlier deletes matched absolute URLs, leaving linked notes under older
// container aliases. Honor the existing explicit deletion, not a new bulk erase.
export function repairDeletedRecordingNotes() {
  const { deletedUris } = useRecordingStore.getState();
  if (!deletedUris.length) return;
  const deleted = new Set(deletedUris.filter(Boolean).map(recordingKey));
  const { notes } = useNotesStore.getState();
  const retained = notes.filter(note => !note.recordingUri || !deleted.has(recordingKey(note.recordingUri)));
  if (retained.length !== notes.length) useNotesStore.setState({ notes: retained });
}

export function startRecordingLibraryRepair() {
  const repair = () => {
    if (
      useRecordingStore.persist.hasHydrated() &&
      useNotesStore.persist.hasHydrated()
    )
      repairDeletedRecordingNotes();
  };
  const recordings = useRecordingStore.persist.onFinishHydration(repair);
  const notes = useNotesStore.persist.onFinishHydration(repair);
  repair();
  return () => {
    recordings();
    notes();
  };
}
