import { LiveData, Service } from '@toeverything/infra';
import dayjs from 'dayjs';

import type { DocsService } from '../../doc';
import {
  getShanghaiDateKey,
  isValidTagJournalDateKey,
} from '../../tag-journal';
import type { TemplateDocService } from '../../template-doc';
import type { JournalStore } from '../store/journal';

export type MaybeDate = Date | string | number;

export const JOURNAL_DATE_FORMAT = 'YYYY-MM-DD';

function getJournalDateKey(maybeDate: MaybeDate) {
  if (typeof maybeDate === 'string' && isValidTagJournalDateKey(maybeDate)) {
    return maybeDate;
  }
  const day = dayjs(maybeDate);
  if (!day.isValid()) throw new Error('Invalid journal date.');
  return getShanghaiDateKey(day.toDate());
}

export class JournalService extends Service {
  constructor(
    private readonly store: JournalStore,
    private readonly docsService: DocsService,
    private readonly templateDocService: TemplateDocService
  ) {
    super();
  }

  allJournalDates$ = this.store.allJournalDates$;

  journalDate$(docId: string) {
    return LiveData.from(this.store.watchDocJournalDate(docId), undefined);
  }
  journalToday$(docId: string) {
    return LiveData.computed(get => {
      const date = get(this.journalDate$(docId));
      if (!date) return false;
      return date === getShanghaiDateKey();
    });
  }

  setJournalDate(docId: string, date: string) {
    this.store.setDocJournalDate(docId, date);
  }

  removeJournalDate(docId: string) {
    this.store.removeDocJournalDate(docId);
  }

  journalsByDate$(date: string) {
    return this.store.docsByJournalDate$(date);
  }

  private createJournal(maybeDate: MaybeDate) {
    const title = getJournalDateKey(maybeDate);
    const docRecord = this.docsService.createDoc({
      title,
    });
    // Anchor metadata at noon in the product's fixed journal timezone. Using
    // the host's local calendar setters can shift the metadata into the
    // previous or next Beijing date when the desktop timezone differs.
    const shanghaiNoon = Date.parse(`${title}T12:00:00+08:00`);
    docRecord.setMeta({
      createDate: shanghaiNoon,
    });

    const enablePageTemplate =
      this.templateDocService.setting.enablePageTemplate$.value;
    const pageTemplateDocId =
      this.templateDocService.setting.pageTemplateDocId$.value;
    const journalTemplateDocId =
      this.templateDocService.setting.journalTemplateDocId$.value;
    // if journal template configured
    if (journalTemplateDocId) {
      this.docsService
        .duplicateFromTemplate(journalTemplateDocId, docRecord.id)
        .catch(console.error);
    }
    // journal template not configured, use page template
    else if (enablePageTemplate && pageTemplateDocId) {
      this.docsService
        .duplicateFromTemplate(pageTemplateDocId, docRecord.id)
        .catch(console.error);
    }
    this.setJournalDate(docRecord.id, title);
    return docRecord;
  }

  ensureJournalByDate(maybeDate: MaybeDate) {
    const title = getJournalDateKey(maybeDate);
    const docs = this.journalsByDate$(title).value;
    if (docs.length) return docs[0];
    return this.createJournal(maybeDate);
  }
}
