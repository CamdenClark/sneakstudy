import { defineDoc, defineExtension, defineTool, type ToolExecutionApi } from '@earendil-works/pi-durable';
import { arr, int, nullable, obj, oneOf, str, type Static } from '@earendil-works/pi-schema';
import type { Context } from '@earendil-works/chord/context';

export const DIAGNOSTIC_QUESTIONS = 3;
export const DIAGNOSTIC_OPTIONS = 4;
const exactly = (count: number) => ({ minItems: count, maxItems: count });
const plan = obj({ skills: arr(str({ maxLength: 90 }), { minItems: 2, maxItems: 5 }) });
const diagnostic = obj({ questions: arr(obj({
  question: str({ maxLength: 160 }),
  options: arr(str({ maxLength: 80 }), exactly(DIAGNOSTIC_OPTIONS)),
  correct: int({ minimum: 0, maximum: DIAGNOSTIC_OPTIONS - 1, description: 'Zero-based index of the correct option.' }),
}), exactly(DIAGNOSTIC_QUESTIONS)) });
const preparation = obj({ openings: arr(obj({
  text: str({ maxLength: 520 }), question: str({ maxLength: 260 }),
}), exactly(DIAGNOSTIC_QUESTIONS)) });
const lesson = obj({
  text: str({ maxLength: 1300 }),
  question: nullable(str({ maxLength: 400 })),
  assessment: nullable(obj({ grade: oneOf(['partial', 'demonstrated']), quote: str({ maxLength: 400 }) })),
  card: nullable(obj({ prompt: str({ maxLength: 260 }), answer: str({ maxLength: 560 }) })),
});

export type DiagnosticQuestion = Static<typeof diagnostic>['questions'][number];
export type Opening = Static<typeof preparation>['openings'][number];
export type Reply = Static<typeof lesson>;

type Artifact = { kind: 'plan'; value: Static<typeof plan> }
  | { kind: 'diagnostic'; value: Static<typeof diagnostic> }
  | { kind: 'preparation'; value: Static<typeof preparation> }
  | { kind: 'lesson'; value: Reply };

export const tutorOutput = defineDoc<{ operationId: string; artifact: Artifact | null }>({
  kind: 'sneakstudy.tutor-output', version: 1, scope: 'conversation', history: 'latest', fork: 'initial',
  initial: () => ({ operationId: '', artifact: null }),
  checkpointWhen: () => true,
});

async function publish(artifact: Artifact, api: ToolExecutionApi, context: Context) {
  await api.commit(async tx => {
    const state = await tx.doc(tutorOutput, api.conversationId);
    // The host arms the document per submission. Replayed calls leave the first result intact.
    if (state.operationId && state.artifact === null) state.artifact = artifact;
  }, context);
  return { control: { terminate: true } };
}

const publishPlan = defineTool({
  name: 'publish_skill_map', description: 'Publish the ordered skill map.', parameters: plan, replay: 'safe',
  execute: (value, api, context) => publish({ kind: 'plan', value }, api, context),
});
const publishDiagnostic = defineTool({
  name: 'publish_diagnostic', description: 'Publish the diagnostic questions and their private answer keys.', parameters: diagnostic, replay: 'safe',
  execute: (value, api, context) => publish({ kind: 'diagnostic', value }, api, context),
});
const publishPreparation = defineTool({
  name: 'publish_lesson_draft', description: 'Publish one lesson opening per concept, in diagnostic order.', parameters: preparation, replay: 'safe',
  execute: (value, api, context) => publish({ kind: 'preparation', value }, api, context),
});
// Keep this registered for durable tool tasks admitted by older deployments.
// New lesson conversations never offer it to the model.
const publishLesson = defineTool({
  name: 'publish_tutor_turn', description: 'Publish the visible tutor reply and any proposed evidence or review card.', parameters: lesson, replay: 'safe',
  execute: (value, api, context) => publish({ kind: 'lesson', value }, api, context),
});

export const tutorTools = {
  plan: publishPlan, diagnostic: publishDiagnostic, preparation: publishPreparation,
};
export const tutorArtifacts = defineExtension({
  name: 'sneakstudy.tutor-artifacts', tools: [publishPlan, publishDiagnostic, publishPreparation, publishLesson],
});
