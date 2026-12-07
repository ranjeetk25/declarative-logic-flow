import { Compass, Sparkles, X } from "lucide-react";
import * as React from "react";
import {
  type PatternDiagnosticAnswers,
  type PatternRecommendation,
  recommendFlowPattern,
} from "../core";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { cn } from "./ui/cn";

export interface PatternCreationPickerProps {
  onSelectPattern: (recommendation: PatternRecommendation) => void;
  readOnly?: boolean;
  onClose?: () => void;
}

interface IntentCardSpec {
  id: string;
  title: string;
  description: string;
  answers: PatternDiagnosticAnswers;
  secondaryAction?: { label: string; answers: PatternDiagnosticAnswers };
}

const INTENT_CARDS: readonly IntentCardSpec[] = [
  {
    id: "priority-fallback",
    title: "Priority / Fallback Rules",
    description:
      "Check conditions from top to bottom and stop at the first match, with a safe default.",
    answers: {
      waitsForExternalEvent: false,
      outputNature: "discrete_decision",
      canOutcomePromoteOrOverride: false,
      ruleShape: "priority_cascade",
    },
  },
  {
    id: "multi-input-matrix",
    title: "Multi-Input Matrix / Grid",
    description:
      "Cross-tabulate two or more inputs in a structured grid to pick an outcome.",
    answers: {
      waitsForExternalEvent: false,
      outputNature: "discrete_decision",
      canOutcomePromoteOrOverride: false,
      ruleShape: "two_d_matrix",
    },
  },
  {
    id: "outcome-promotion-chain",
    title: "Outcome Promotion Chain",
    description:
      "Start with a base outcome and promote, demote, or override it through follow-up rules.",
    answers: {
      waitsForExternalEvent: false,
      outputNature: "discrete_decision",
      canOutcomePromoteOrOverride: true,
    },
  },
  {
    id: "weighted-scorecard",
    title: "Weighted Scorecard & Bands",
    description:
      "Combine weighted factors into a score and map the result into threshold bands.",
    answers: {
      waitsForExternalEvent: false,
      outputNature: "score_bands",
    },
  },
  {
    id: "waterfall-or-gates",
    title: "Calculation Waterfall or Eligibility Gates",
    description:
      "Build a step-by-step running calculation or run an ordered fail-fast checklist.",
    answers: {
      waitsForExternalEvent: false,
      outputNature: "waterfall_amount",
    },
    secondaryAction: {
      label: "Eligibility Gates",
      answers: {
        waitsForExternalEvent: false,
        outputNature: "discrete_decision",
        canOutcomePromoteOrOverride: false,
        ruleShape: "fail_fast_gates",
      },
    },
  },
  {
    id: "stateful-event-flow",
    title: "Stateful Screen / Event Flow",
    description:
      "Pause on a step and advance to the next stage when an external event arrives.",
    answers: { waitsForExternalEvent: true },
  },
];

const INITIAL_ANSWERS: PatternDiagnosticAnswers = {
  waitsForExternalEvent: false,
  outputNature: "discrete_decision",
  canOutcomePromoteOrOverride: false,
  ruleShape: "priority_cascade",
};

function QuestionRow<T extends string | boolean>({
  prompt,
  value,
  options,
  onSelect,
}: {
  prompt: string;
  value: T | undefined;
  options: readonly { label: string; value: T }[];
  onSelect: (next: T) => void;
}): React.JSX.Element {
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-xs font-medium">{prompt}</span>
      <div className="flex flex-wrap gap-1.5">
        {options.map((opt) => (
          <Button
            key={String(opt.value)}
            type="button"
            size="sm"
            variant={value === opt.value ? "default" : "outline"}
            onClick={() => onSelect(opt.value)}
          >
            {opt.label}
          </Button>
        ))}
      </div>
    </div>
  );
}

/**
 * Plain-English flow pattern picker with 6 intent cards and a 4-question
 * "Help me choose" wizard backed by `recommendFlowPattern`.
 */
export function PatternCreationPicker({
  onSelectPattern,
  readOnly = false,
  onClose,
}: PatternCreationPickerProps): React.JSX.Element {
  const [showWizard, setShowWizard] = React.useState(false);
  const [answers, setAnswers] =
    React.useState<PatternDiagnosticAnswers>(INITIAL_ANSWERS);

  const wizardRecommendation = React.useMemo(
    () => recommendFlowPattern(answers),
    [answers],
  );

  const handleChoose = (diagnosticAnswers: PatternDiagnosticAnswers) => {
    if (readOnly) return;
    onSelectPattern(recommendFlowPattern(diagnosticAnswers));
  };

  return (
    <section
      className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4 text-card-foreground"
      data-testid="pattern-creation-picker"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold">
            Choose a flow starting point
          </h2>
          <p className="text-xs text-muted-foreground">
            Pick the shape that best matches how decisions are made, or answer a
            few quick questions.
          </p>
        </div>
        <div className="flex items-center gap-1.5">
          <Button
            type="button"
            size="sm"
            variant={showWizard ? "secondary" : "outline"}
            onClick={() => setShowWizard((prev) => !prev)}
            data-testid="pattern-wizard-toggle"
          >
            <Compass className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
            Help me choose
          </Button>
          {onClose ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              aria-label="Close pattern picker"
              onClick={onClose}
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </Button>
          ) : null}
        </div>
      </div>

      {showWizard ? (
        <div
          className="flex flex-col gap-3 rounded-md border border-border/80 bg-muted/25 p-3"
          data-testid="pattern-wizard"
        >
          <QuestionRow
            prompt="1. Does this flow wait for an external event before continuing?"
            value={answers.waitsForExternalEvent}
            options={[
              { label: "No, decide immediately", value: false },
              { label: "Yes, waits for an event", value: true },
            ]}
            onSelect={(waitsForExternalEvent) =>
              setAnswers((prev) => ({ ...prev, waitsForExternalEvent }))
            }
          />

          {!answers.waitsForExternalEvent ? (
            <QuestionRow
              prompt="2. What kind of result does this flow produce?"
              value={answers.outputNature}
              options={[
                {
                  value: "discrete_decision",
                  label: "A discrete decision or category",
                },
                {
                  value: "score_bands",
                  label: "A weighted score mapped to bands",
                },
                {
                  value: "waterfall_amount",
                  label: "A step-by-step calculated amount",
                },
              ]}
              onSelect={(outputNature) =>
                setAnswers((prev) => ({ ...prev, outputNature }))
              }
            />
          ) : null}

          {!answers.waitsForExternalEvent &&
          answers.outputNature === "discrete_decision" ? (
            <QuestionRow
              prompt="3. Can an initial outcome be promoted, demoted, or overridden?"
              value={answers.canOutcomePromoteOrOverride}
              options={[
                { label: "No, one-step decision", value: false },
                { label: "Yes, follow-up promotions/overrides", value: true },
              ]}
              onSelect={(canOutcomePromoteOrOverride) =>
                setAnswers((prev) => ({ ...prev, canOutcomePromoteOrOverride }))
              }
            />
          ) : null}

          {!answers.waitsForExternalEvent &&
          answers.outputNature === "discrete_decision" &&
          !answers.canOutcomePromoteOrOverride ? (
            <QuestionRow
              prompt="4. Which rule layout fits best?"
              value={answers.ruleShape}
              options={[
                {
                  value: "priority_cascade",
                  label: "Priority / fallback list",
                },
                { value: "two_d_matrix", label: "2D input grid" },
                {
                  value: "fail_fast_gates",
                  label: "Fail-fast eligibility gates",
                },
                { value: "nested_tree", label: "Nested branching tree" },
              ]}
              onSelect={(ruleShape) =>
                setAnswers((prev) => ({ ...prev, ruleShape }))
              }
            />
          ) : null}

          <div
            className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-background p-3"
            data-testid="pattern-wizard-result"
          >
            <div className="flex flex-col gap-0.5">
              <div className="flex items-center gap-1.5">
                <Sparkles
                  className="h-3.5 w-3.5 text-primary"
                  aria-hidden="true"
                />
                <span className="text-xs font-semibold">
                  Recommended: {wizardRecommendation.title}
                </span>
                <Badge variant="secondary" className="text-[10px]">
                  {wizardRecommendation.patternKind}
                </Badge>
              </div>
              <p className="text-xs text-muted-foreground">
                {wizardRecommendation.rationale}
              </p>
            </div>
            <Button
              type="button"
              size="sm"
              disabled={readOnly}
              onClick={() => onSelectPattern(wizardRecommendation)}
              data-testid="pattern-wizard-use"
            >
              Use this template
            </Button>
          </div>
        </div>
      ) : null}

      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
        {INTENT_CARDS.map((card) => (
          <div
            key={card.id}
            className={cn(
              "flex flex-col justify-between gap-2 rounded-md border border-border bg-background p-3",
              "transition-colors hover:border-primary/50",
            )}
            data-testid={`pattern-card-${card.id}`}
          >
            <div className="flex flex-col gap-1">
              <h3 className="text-xs font-semibold">{card.title}</h3>
              <p className="text-xs text-muted-foreground">
                {card.description}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-1.5 pt-1">
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={readOnly}
                onClick={() => handleChoose(card.answers)}
              >
                {card.secondaryAction
                  ? "Calculation Waterfall"
                  : "Use template"}
              </Button>
              {card.secondaryAction ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={readOnly}
                  onClick={() => {
                    if (card.secondaryAction) {
                      handleChoose(card.secondaryAction.answers);
                    }
                  }}
                >
                  {card.secondaryAction.label}
                </Button>
              ) : null}
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}
