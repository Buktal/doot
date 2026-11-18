import { useState } from "react";
import type {
  InteractionReply,
  InteractionRequest,
  QuestionAnswer,
  QuestionRequest,
} from "@/agent/types";

type Reply = (reply: InteractionReply) => void;

export function InteractionCard({
  request,
  onReply,
}: {
  request: InteractionRequest;
  onReply: Reply;
}) {
  if (request.kind === "question") {
    return <QuestionCard request={request} onReply={onReply} />;
  }

  return (
    <section className="interaction" aria-label="工具审批">
      <h3>允许执行 {request.title}？</h3>
      {request.detail && <pre>{request.detail}</pre>}
      <div className="actions">
        {request.options.map((option) => (
          <button
            key={option.id}
            type="button"
            title={option.description ?? undefined}
            onClick={() => onReply({ type: "choose", optionId: option.id })}
          >
            {option.label}
          </button>
        ))}
      </div>
    </section>
  );
}

function QuestionCard({
  request,
  onReply,
}: {
  request: QuestionRequest;
  onReply: Reply;
}) {
  const [answers, setAnswers] = useState<Record<string, QuestionAnswer>>({});
  const ready = request.questions.every(({ id }) => {
    const answer = answers[id];
    return answer?.type === "choices"
      ? answer.optionIds.length > 0
      : !!answer?.text.trim();
  });

  return (
    <form
      className="interaction"
      onSubmit={(event) => {
        event.preventDefault();
        if (ready) onReply({ type: "answer", answers });
      }}
    >
      {request.questions.map((question) => {
        const answer = answers[question.id];
        const selected = answer?.type === "choices" ? answer.optionIds : [];
        return (
          <fieldset key={question.id}>
            <legend>{question.prompt}</legend>
            {question.options.map((option) => (
              <label className="choice" key={option.id}>
                <input
                  type={question.multiple ? "checkbox" : "radio"}
                  name={`${request.id}:${question.id}`}
                  checked={selected.includes(option.id)}
                  onChange={(event) => {
                    let next = [option.id];
                    if (question.multiple) {
                      next = event.currentTarget.checked
                        ? [...selected, option.id]
                        : selected.filter((id) => id !== option.id);
                    }
                    setAnswers({
                      ...answers,
                      [question.id]: { type: "choices", optionIds: next },
                    });
                  }}
                />
                <span>
                  {option.label}
                  {option.description && <small>{option.description}</small>}
                </span>
              </label>
            ))}
            {question.allowsText && (
              <input
                type={question.sensitive ? "password" : "text"}
                aria-label={`${question.prompt}的自定义回答`}
                placeholder="自定义回答"
                value={answer?.type === "text" ? answer.text : ""}
                onChange={(event) =>
                  setAnswers({
                    ...answers,
                    [question.id]: {
                      type: "text",
                      text: event.currentTarget.value,
                    },
                  })
                }
              />
            )}
          </fieldset>
        );
      })}
      <div className="actions">
        <button type="button" onClick={() => onReply({ type: "dismiss" })}>
          跳过
        </button>
        <button className="primary" type="submit" disabled={!ready}>
          发送回答
        </button>
      </div>
    </form>
  );
}
