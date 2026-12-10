// ============================================================
// MODULE COMPLETION
// Everything that happens when a module is completed: it's marked
// complete, then either the next module opens (starting its 5-day
// clock) or - at the midpoint and final modules - the Study and
// Review step opens with its content copied in. Shared by the manual
// "Mark Complete" route AND by finishing a module's last section, so
// both always do exactly the same thing.
// ============================================================
const prisma = require('./db');
const { midpointModule, gateAfterModule } = require('./gates');

const FIVE_DAYS_IN_MS = 5 * 24 * 60 * 60 * 1000;

// Collects the flashcards a review gate should pull in: this plan's own
// earlier modules (midterm = first half, final = second half), with a
// fallback to the path's current flashcards for any module that has none.
async function collectPriorModuleCards(plan, gatePosition) {
  const midpoint = midpointModule(plan.moduleCount);
  // Midterm pulls from modules 1 through the midpoint. Final
  // pulls from the SECOND half only (midpoint+1 through the
  // end) - the material not already covered by the midterm,
  // not a comprehensive re-pull of everything.
  const minSequenceOrder = gatePosition === 'AFTER_MODULE_4' ? 1 : midpoint + 1;
  const maxSequenceOrder = gatePosition === 'AFTER_MODULE_4' ? midpoint : plan.moduleCount;

  const priorModules = await prisma.module.findMany({
    where: { planId: plan.id, sequenceOrder: { gte: minSequenceOrder, lte: maxSequenceOrder } },
    orderBy: { sequenceOrder: 'asc' },
    include: {
      sections: {
        orderBy: { order: 'asc' },
        include: {
          tasks: {
            where: { taskType: 'FLASHCARD' },
            orderBy: { order: 'asc' },
            include: { checklistItems: { orderBy: { order: 'asc' } } },
          },
        },
      },
    },
  });

  const aggregatedCards = [];
  for (const priorModule of priorModules) {
    const sourceLabel = `Module ${priorModule.sequenceOrder}${priorModule.title ? ' — ' + priorModule.title : ''}`;
    const moduleCards = [];
    for (const priorSection of priorModule.sections) {
      for (const priorTask of priorSection.tasks) {
        for (const card of priorTask.checklistItems) {
          moduleCards.push({ text: card.text, description: card.description, sourceLabel });
        }
      }
    }

    // Fallback: if this plan's own copy of the module has no
    // flashcards at all (e.g. the plan was created before the
    // flashcards were added to the path), use the path's
    // current flashcards for that module instead. A module
    // that already has cards in this plan is never touched.
    if (moduleCards.length === 0 && plan.pathId) {
      const moduleTemplate = await prisma.moduleTemplate.findUnique({
        where: { pathId_sequenceOrder: { pathId: plan.pathId, sequenceOrder: priorModule.sequenceOrder } },
        include: {
          sectionTemplates: {
            orderBy: { order: 'asc' },
            include: {
              taskTemplates: {
                where: { taskType: 'FLASHCARD' },
                orderBy: { order: 'asc' },
                include: { checklistItemTemplates: { orderBy: { order: 'asc' } } },
              },
            },
          },
        },
      });
      for (const st of (moduleTemplate ? moduleTemplate.sectionTemplates : [])) {
        for (const tt of st.taskTemplates) {
          for (const item of tt.checklistItemTemplates) {
            moduleCards.push({ text: item.text, description: item.description, sourceLabel });
          }
        }
      }
    }

    aggregatedCards.push(...moduleCards);
  }
  return aggregatedCards;
}

// Copies this path's Study & Review content (sections, tasks, flashcards)
// into a review step, then pulls in the flashcards from the plan's
// earlier modules. Used when the step opens AND by the "rebuild" fix
// for a step that was opened before its content existed.
async function fillReviewStepFromGate(plan, reviewStep, gatePosition) {
    if (plan.pathId) {
      const gate = await prisma.reviewGateTemplate.findUnique({
        where: { pathId_gatePosition: { pathId: plan.pathId, gatePosition } },
        include: {
          sectionTemplates: {
            orderBy: { order: 'asc' },
            include: {
              taskTemplates: {
                orderBy: { order: 'asc' },
                include: {
                  checklistItemTemplates: { orderBy: { order: 'asc' } },
                  choiceOptionTemplates: { orderBy: { order: 'asc' } },
                  quizQuestionTemplates: {
                    orderBy: { order: 'asc' },
                    include: { choiceOptionTemplates: { orderBy: { order: 'asc' } } },
                  },
                },
              },
            },
          },
        },
      });

      if (gate) {
        const flashcardTaskIds = [];
        for (const sectionTemplate of gate.sectionTemplates) {
          const section = await prisma.moduleSection.create({
            data: { reviewStepId: reviewStep.id, order: sectionTemplate.order, title: sectionTemplate.title },
          });

          for (const taskTemplate of sectionTemplate.taskTemplates) {
            const moduleTask = await prisma.moduleTask.create({
              data: {
                sectionId: section.id,
                order: taskTemplate.order,
                text: taskTemplate.text,
                content: taskTemplate.content,
                taskType: taskTemplate.taskType,
                assignedTo: taskTemplate.assignedTo,
                correctAnswer: taskTemplate.correctAnswer,
                link: taskTemplate.link,
                pageReference: taskTemplate.pageReference,
                tableLeftHeader: taskTemplate.tableLeftHeader,
                tableRightHeader: taskTemplate.tableRightHeader,
                tableMiddleHeader: taskTemplate.tableMiddleHeader,
                tableHeaderColor: taskTemplate.tableHeaderColor,
                tableRowColorA: taskTemplate.tableRowColorA,
                tableRowColorB: taskTemplate.tableRowColorB,
              },
            });

            for (const item of taskTemplate.checklistItemTemplates) {
              await prisma.taskChecklistItem.create({
                data: {
                  moduleTaskId: moduleTask.id,
                  order: item.order,
                  text: item.text,
                  description: item.description,
                  link: item.link,
                  quoteText: item.quoteText,
                  middleText: item.middleText,
                },
              });
            }

            for (const option of taskTemplate.choiceOptionTemplates) {
              await prisma.taskChoiceOption.create({
                data: { moduleTaskId: moduleTask.id, order: option.order, text: option.text, isCorrect: option.isCorrect },
              });
            }

            for (const qt of taskTemplate.quizQuestionTemplates) {
              const quizQuestion = await prisma.sectionQuizQuestion.create({
                data: { moduleTaskId: moduleTask.id, order: qt.order, text: qt.text, content: qt.content },
              });
              for (const opt of qt.choiceOptionTemplates) {
                await prisma.sectionQuizChoiceOption.create({
                  data: { questionId: quizQuestion.id, order: opt.order, text: opt.text, isCorrect: opt.isCorrect },
                });
              }
            }

            if (taskTemplate.taskType === 'FLASHCARD') {
              flashcardTaskIds.push(moduleTask.id);
            }
          }
        }

        // Every Flashcard Set task in a review gate automatically pulls
        // in all the flashcards from earlier modules - appended after
        // whatever the admin manually authored, each one tagged with
        // which module it actually came from. Snapshotted once, right
        // now, so it never shifts under someone mid-review even if the
        // source modules' content changes later.
        if (flashcardTaskIds.length > 0) {
          const aggregatedCards = await collectPriorModuleCards(plan, gatePosition);

          if (aggregatedCards.length > 0) {
            for (const flashcardTaskId of flashcardTaskIds) {
              const existingCount = await prisma.taskChecklistItem.count({ where: { moduleTaskId: flashcardTaskId } });
              for (let i = 0; i < aggregatedCards.length; i++) {
                const card = aggregatedCards[i];
                await prisma.taskChecklistItem.create({
                  data: {
                    moduleTaskId: flashcardTaskId,
                    order: existingCount + i + 1,
                    text: card.text,
                    description: card.description,
                    sourceLabel: card.sourceLabel,
                  },
                });
              }
            }
          }
        }
      }
    }
}

// Returns { completedModule, reviewStepOpened } or
// { completedModule, nextModuleOpened }, or null if the module was no
// longer OPEN by the time this ran (someone else just completed it).
async function completeModuleRecord(module, actorId) {
  const moduleId = module.id;

  const now = new Date();

  // Claim the completion atomically: only one caller can flip OPEN -> COMPLETED,
  // so a double click (or two people finishing the last sections at the same
  // instant) can never open the next module or the review step twice.
  const claimed = await prisma.module.updateMany({
    where: { id: moduleId, status: 'OPEN' },
    data: { status: 'COMPLETED', completedAt: now },
  });
  if (claimed.count === 0) return null;
  const updated = await prisma.module.findUnique({ where: { id: moduleId } });

  await prisma.moduleEvent.create({
    data: { moduleId, eventType: 'COMPLETED', actorId },
  });

  // The midpoint and final modules lead into a "Study and Review"
  // step before the assessment - not straight to the assessment
  // itself. Uses this plan's OWN moduleCount, so this correctly finds
  // the right gate regardless of how many modules the plan has.
  const plan = await prisma.developmentPlan.findUnique({ where: { id: module.planId } });
  const gatePosition = gateAfterModule(module.sequenceOrder, plan.moduleCount);
  if (gatePosition) {
    const reviewStep = await prisma.reviewStep.create({
      data: { planId: module.planId, gatePosition, status: 'OPEN', openedAt: new Date() },
    });

    // Copy this path's review-gate content (if any) into real
    // sections/tasks for this specific review step - same nested
    // copy pattern plans.js uses for a regular module's sections,
    // just attaching via reviewStepId instead of moduleId. Older
    // plans, or a path with nothing authored yet, just get an empty
    // review step, same as before this feature existed.
    await fillReviewStepFromGate(plan, reviewStep, gatePosition);

    return { completedModule: updated, reviewStepOpened: reviewStep };
  }

  // Find and open the next module in this plan, if there is one
  const nextModule = await prisma.module.findFirst({
    where: { planId: module.planId, sequenceOrder: module.sequenceOrder + 1 },
  });

  if (nextModule) {
    const nextDueAt = new Date(now.getTime() + FIVE_DAYS_IN_MS);
    await prisma.module.update({
      where: { id: nextModule.id },
      data: { status: 'OPEN', openedAt: now, dueAt: nextDueAt },
    });
    await prisma.moduleEvent.create({
      data: { moduleId: nextModule.id, eventType: 'OPENED', actorId: null }, // null = triggered by the system, not a person
    });
  }

  return { completedModule: updated, nextModuleOpened: !!nextModule };
}


// Adds ONLY the missing auto-pulled flashcards to an open Study & Review,
// without deleting or resetting anything - safe even after someone has
// finished sections. Cards already on a Flashcard Set (same text and same
// module label) are skipped. If the step has no Flashcard Set task at all
// but the path's Study & Review defines one, a new section holding just
// that flashcard task is appended.
async function addMissingFlashcards(plan, reviewStep, gatePosition) {
  const result = { added: 0, createdSection: false, reason: null };
  if (!plan.pathId) { result.reason = 'plan has no path'; return result; }

  const cards = await collectPriorModuleCards(plan, gatePosition);
  if (cards.length === 0) { result.reason = 'no flashcards found in the modules'; return result; }

  let tasks = await prisma.moduleTask.findMany({
    where: { taskType: 'FLASHCARD', section: { reviewStepId: reviewStep.id } },
  });

  if (tasks.length === 0) {
    const gate = await prisma.reviewGateTemplate.findUnique({
      where: { pathId_gatePosition: { pathId: plan.pathId, gatePosition } },
      include: { sectionTemplates: { orderBy: { order: 'asc' }, include: { taskTemplates: { where: { taskType: 'FLASHCARD' }, orderBy: { order: 'asc' } } } } },
    });
    const sectionTemplate = gate && gate.sectionTemplates.find((st) => st.taskTemplates.length > 0);
    if (!sectionTemplate) { result.reason = "the path's Study & Review has no Flashcard Set task"; return result; }
    const existingSections = await prisma.moduleSection.findMany({ where: { reviewStepId: reviewStep.id } });
    const maxOrder = existingSections.reduce((m, sec) => Math.max(m, sec.order || 0), 0);
    const section = await prisma.moduleSection.create({
      data: { reviewStepId: reviewStep.id, order: maxOrder + 1, title: sectionTemplate.title },
    });
    for (const tt of sectionTemplate.taskTemplates) {
      await prisma.moduleTask.create({
        data: { sectionId: section.id, order: tt.order, text: tt.text, content: tt.content, taskType: 'FLASHCARD', assignedTo: tt.assignedTo },
      });
    }
    result.createdSection = true;
    tasks = await prisma.moduleTask.findMany({ where: { taskType: 'FLASHCARD', sectionId: section.id } });
  }

  for (const task of tasks) {
    const existing = await prisma.taskChecklistItem.findMany({ where: { moduleTaskId: task.id } });
    const have = new Set(existing.map((c) => `${c.sourceLabel || ''}||${c.text}`));
    let order = existing.reduce((m, c) => Math.max(m, c.order || 0), 0);
    for (const card of cards) {
      const key = `${card.sourceLabel || ''}||${card.text}`;
      if (have.has(key)) continue;
      order += 1;
      await prisma.taskChecklistItem.create({
        data: { moduleTaskId: task.id, order, text: card.text, description: card.description, sourceLabel: card.sourceLabel },
      });
      have.add(key);
      result.added += 1;
    }
  }
  return result;
}

module.exports = { completeModuleRecord, fillReviewStepFromGate, addMissingFlashcards };
