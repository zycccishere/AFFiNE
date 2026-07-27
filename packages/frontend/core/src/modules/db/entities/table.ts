import type {
  Table as OrmTable,
  TableSchemaBuilder,
} from '@toeverything/infra';
import { Entity, LiveData } from '@toeverything/infra';
import { distinctUntilChanged, map } from 'rxjs';

import type { WorkspaceService } from '../../workspace';

export class WorkspaceDBTable<
  Schema extends TableSchemaBuilder,
> extends Entity<{
  table: OrmTable<Schema>;
  storageDocId: string;
}> {
  readonly table = this.props.table;

  constructor(private readonly workspaceService: WorkspaceService) {
    super();
  }

  isReady$ = LiveData.from(
    this.workspaceService.workspace.engine.doc
      .docState$(this.props.storageDocId)
      .pipe(
        map(docState => docState.ready),
        distinctUntilChanged()
      ),
    false
  );

  /**
   * Unlike `isReady$`, this also becomes true for a valid empty table after
   * its local snapshot has been read. Use this before the first write.
   */
  isLoaded$ = LiveData.from(
    this.workspaceService.workspace.engine.doc
      .docState$(this.props.storageDocId)
      .pipe(
        map(docState => docState.loaded),
        distinctUntilChanged()
      ),
    false
  );

  /** The initial local load and current remote synchronization are complete. */
  isSynchronized$ = LiveData.from(
    this.workspaceService.workspace.engine.doc
      .docState$(this.props.storageDocId)
      .pipe(
        map(
          docState =>
            docState.loaded &&
            !docState.updating &&
            docState.synced &&
            !docState.syncing &&
            docState.syncErrorMessage === null
        ),
        distinctUntilChanged()
      ),
    false
  );

  /** Sanitized by consumers before presentation; never display this raw. */
  syncErrorMessage$ = LiveData.from(
    this.workspaceService.workspace.engine.doc
      .docState$(this.props.storageDocId)
      .pipe(
        map(docState => docState.syncErrorMessage),
        distinctUntilChanged()
      ),
    null
  );

  isSyncing$ = LiveData.from(
    this.workspaceService.workspace.engine.doc
      .docState$(this.props.storageDocId)
      .pipe(
        map(docState => docState.syncing),
        distinctUntilChanged()
      ),
    false
  );

  isLoading$ = LiveData.from(
    this.workspaceService.workspace.engine.doc
      .docState$(this.props.storageDocId)
      .pipe(map(docState => !docState.loaded)),
    false
  );

  create = this.table.create.bind(this.table) as typeof this.table.create;
  update = this.table.update.bind(this.table) as typeof this.table.update;
  get = this.table.get.bind(this.table) as typeof this.table.get;
  // eslint-disable-next-line rxjs/finnish
  get$ = this.table.get$.bind(this.table) as typeof this.table.get$;
  find = this.table.find.bind(this.table) as typeof this.table.find;
  // eslint-disable-next-line rxjs/finnish
  find$ = this.table.find$.bind(this.table) as typeof this.table.find$;
  select = this.table.select.bind(this.table) as typeof this.table.select;
  // eslint-disable-next-line rxjs/finnish
  select$ = this.table.select$.bind(this.table) as typeof this.table.select$;
  keys = this.table.keys.bind(this.table) as typeof this.table.keys;
  delete = this.table.delete.bind(this.table) as typeof this.table.delete;
}
