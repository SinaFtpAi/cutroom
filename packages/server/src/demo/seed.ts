import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { ProjectPriority, StationName } from '@cutwright/schema';

import type { ProjectService } from '../projects/index.js';
import { DEV_WORKSPACE_ID } from '../projects/index.js';
import type { StationService } from '../stations/index.js';
import type { VersionService } from '../versions/index.js';
import { DEMO_INVALID_CODE, demoError } from './codes.js';
import { loadDemoSource } from './source.js';
import type { DemoFormatKind, DemoSource } from './source.js';

/**
 * The subset of the server services the demo seed writes through. The
 * real {@link ServerApp} satisfies it structurally, so tests can pass
 * an app or just the three services they wire.
 */
export interface DemoSeedServices {
  /** Formats and format versions created from `demo/formats`. */
  versionService: Pick<VersionService, 'createFormat' | 'publishFormatVersion'>;
  /** Projects and edit records created for `demo/projects.yaml`. */
  projectService: Pick<ProjectService, 'createProject' | 'createEdit'>;
  /** Station lines created and advanced to each edit's waiting station. */
  stationService: Pick<
    StationService,
    'createEditStations' | 'listStationsForEdit' | 'runManualDraft' | 'approveStation'
  >;
}

/** Options for {@link seedDemoInstance}. */
export interface SeedDemoOptions {
  /** Absolute demo source folder; the repository's `demo/` by default. */
  demoDir?: string;
  /** Owning workspace id; the dev workspace by default. */
  workspaceId?: string;
  /** Account id recorded as project creator, edit author and approver. */
  ownerId: string;
  /** Id factory for edits; `crypto.randomUUID` by default. */
  newId?: () => string;
}

/** One seeded demo format in the seed summary. */
export interface SeededDemoFormat {
  /** Format id in the server's format service. */
  id: string;
  /** Creator id. */
  creatorId: string;
  /** Format kind. */
  kind: DemoFormatKind;
  /** First format version id. */
  versionId: string;
  /** Station line of the format version. */
  stations: StationName[];
}

/** One seeded demo project in the seed summary. */
export interface SeededDemoProject {
  /** Project id. */
  id: string;
  /** Project key from `demo/projects.yaml`. */
  key: string;
  /** Project name. */
  name: string;
  /** Scheduling priority. */
  priority: ProjectPriority;
}

/** One seeded demo edit in the seed summary. */
export interface SeededDemoEdit {
  /** Edit id. */
  id: string;
  /** Title from the demo edit spec. */
  title: string;
  /** Creator id. */
  creatorId: string;
  /** Format kind. */
  kind: DemoFormatKind;
  /** Owning project key. */
  projectKey: string;
  /** Format id of the edit. */
  formatId: string;
  /** Station the edit waits at, in awaiting-approval. */
  waitingAt: StationName;
  /** Station row id that waits for approval. */
  waitingStationId: string;
}

/** Summary returned by {@link seedDemoInstance}. */
export interface SeededDemo {
  /** Demo source folder the seed read. */
  demoDir: string;
  /** The two demo creator ids. */
  creators: string[];
  /** Seeded formats (six: two creators times three kinds). */
  formats: SeededDemoFormat[];
  /** Seeded projects (three). */
  projects: SeededDemoProject[];
  /** Seeded edits (seven, one waiting at each station). */
  edits: SeededDemoEdit[];
}

/**
 * Resolves the default demo folder beside the checkout root from this
 * module's own URL (`packages/server/src/demo/seed.ts` up four levels).
 *
 * @returns Absolute path of the repository `demo/` folder.
 */
function defaultDemoDirectory(): string {
  return fileURLToPath(new URL('../../../../demo', import.meta.url));
}

/**
 * Seeds a fresh server instance with the neutral demo workspace
 * (`demo/`): the two creators' six formats and first format versions,
 * the three demo projects, and the seven demo edits, each advanced so
 * exactly one station awaits approval at every station of the line.
 *
 * The seed only calls the public server services, so it runs against
 * a clean in-memory app in tests and against any database-backed app
 * once the PostgreSQL stores wire the same services. A failed seed
 * never claims success: every thrown CutwrightError surfaces to the
 * caller before the summary is returned.
 *
 * @param services - Server services the seed writes through.
 * @param options - Demo folder, workspace id, owner account and id factory.
 * @returns The seeded creators, formats, projects and edits.
 * @throws {CutwrightError} From the demo loader or a service refusal.
 */
export async function seedDemoInstance(
  services: DemoSeedServices,
  options: SeedDemoOptions,
): Promise<SeededDemo> {
  const demoDir = options.demoDir ?? defaultDemoDirectory();
  const projectsPath = join(demoDir, 'projects.yaml');
  const source: DemoSource = loadDemoSource(demoDir);
  const workspaceId = options.workspaceId ?? DEV_WORKSPACE_ID;
  const newId = options.newId ?? ((): string => randomUUID());

  const formats: SeededDemoFormat[] = [];
  const formatByKey = new Map<string, SeededDemoFormat>();
  for (const format of source.formats) {
    const created = await services.versionService.createFormat({
      workspaceId,
      creatorId: format.creator,
      kind: format.kind,
      creatorSlug: format.creator,
      workspaceName: source.workspace.name,
    });
    const version = await services.versionService.publishFormatVersion(created.id, {
      preset: format.preset,
      playbook: format.playbookText,
      rubric: format.rubricText,
      reason: 'Demo format loaded from the demo workspace.',
      actor: 'import',
    });
    const seeded: SeededDemoFormat = {
      id: created.id,
      creatorId: format.creator,
      kind: format.kind,
      versionId: version.id,
      stations: version.stations,
    };
    formats.push(seeded);
    formatByKey.set(`${format.creator}/${format.kind}`, seeded);
  }

  const projects: SeededDemoProject[] = [];
  const edits: SeededDemoEdit[] = [];
  for (const project of source.projects) {
    const createdProject = await services.projectService.createProject({
      name: project.name,
      workspaceId,
      priority: project.priority,
      createdBy: options.ownerId,
    });
    projects.push({
      id: createdProject.id,
      key: project.key,
      name: createdProject.name,
      priority: createdProject.priority,
    });

    for (const ref of project.edits) {
      const format = formatByKey.get(`${ref.creator}/${ref.kind}`);
      const editSource = source.edits.find(
        (candidate) =>
          candidate.creator === ref.creator &&
          candidate.kind === ref.kind &&
          candidate.slug === ref.slug,
      );
      if (format === undefined || editSource === undefined) {
        // loadDemoSource already validated the references; this guard
        // only keeps the loop type-safe without non-null assertions.
        throw demoError(
          DEMO_INVALID_CODE,
          `Demo edit ${ref.creator}/${ref.kind}/${ref.slug} has no format or source.`,
          'Fix the edit reference in demo/projects.yaml so it names a loaded format and edit.',
          projectsPath,
        );
      }
      const editId = newId();
      const title = editSource.spec.title;
      const spec = editSource.spec as unknown as Record<string, unknown>;
      await services.projectService.createEdit({
        id: editId,
        projectId: createdProject.id,
        title,
        formatId: format.id,
        createdBy: options.ownerId,
      });
      await services.stationService.createEditStations({
        editId,
        projectId: createdProject.id,
        title,
        kind: ref.kind,
        presetStations: format.stations,
        formatId: format.id,
        spec,
        authorId: options.ownerId,
      });

      const stations = await services.stationService.listStationsForEdit(editId);
      const targetOrdinal = stations.findIndex((station) => station.name === ref.station);
      for (let ordinal = 0; ordinal <= targetOrdinal; ordinal += 1) {
        const currentStations = await services.stationService.listStationsForEdit(editId);
        let station = currentStations[ordinal];
        if (station === undefined) {
          throw demoError(
            DEMO_INVALID_CODE,
            `Demo edit ${editId} is missing station ordinal ${String(ordinal)}.`,
            `Check the ${ref.creator}/${ref.kind} format station line, then seed the demo again.`,
            join(demoDir, 'formats', ref.creator, ref.kind, 'preset.yaml'),
          );
        }
        if (station.state === 'queued') {
          station = await services.stationService.runManualDraft(station.id);
        }
        if (ordinal < targetOrdinal) {
          await services.stationService.approveStation(
            station.id,
            options.ownerId,
            'Demo seed: station approved.',
          );
        }
      }
      const finalStations = await services.stationService.listStationsForEdit(editId);
      const waiting = finalStations.find((station) => station.name === ref.station);
      if (waiting === undefined) {
        throw demoError(
          DEMO_INVALID_CODE,
          `Demo edit ${editId} has no station named ${ref.station}.`,
          "Set the edit's station to one on its format station line in demo/projects.yaml.",
          projectsPath,
        );
      }
      edits.push({
        id: editId,
        title,
        creatorId: ref.creator,
        kind: ref.kind,
        projectKey: project.key,
        formatId: format.id,
        waitingAt: ref.station,
        waitingStationId: waiting.id,
      });
    }
  }

  return {
    demoDir,
    creators: source.creators,
    formats,
    projects,
    edits,
  };
}
