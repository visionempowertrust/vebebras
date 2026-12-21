import { QUIZ_DURATION_MINUTES } from "./api.js";
import { languages } from "./languages.js";

export const MAX_QUIZ_TEMPLATE_BYTES = 4_000_000;

const maxStoredQuizBytes = 3_000_000;
const schemaVersion = 1;
const utf8 = new TextEncoder();
const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const choiceTypes = new Set(["radio", "checkbox"]);
const questionTypes = new Set([...choiceTypes, "short", "long"]);
const templateFields = new Set(["schemaVersion", "title", "description", "language", "duration_minutes", "questions", "id", "status"]);
const questionFields = new Set(["id", "type", "prompt", "required", "points", "options", "correct"]);
const optionFields = new Set(["id", "label"]);

function record(value, context, allowedFields) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${context} must be a JSON object.`);
  }
  if (allowedFields && Object.keys(value).some(key => !allowedFields.has(key))) {
    throw new Error(`${context} contains an unsupported field.`);
  }
  return value;
}

function boundedArray(value = [], context, maximum) {
  if (!Array.isArray(value)) throw new Error(`${context} must be a JSON array.`);
  if (value.length > maximum) throw new Error(`${context} can have at most ${maximum} entries.`);
  return value;
}

function checkText(value, context, limit) {
  if (typeof value !== "string") throw new Error(`${context} must be text.`);
  if (/[\u0000\uD800-\uDFFF]/u.test(value)) throw new Error(`${context} contains invalid text characters.`);
  if ([...value].length > limit) throw new Error(`${context} can have at most ${limit} characters.`);
  return value;
}

function translations(value = { en: "" }, context, limit, additionalLanguage) {
  record(value, context);
  return Object.fromEntries(Object.entries(value).map(([language, content]) => {
    if (!Object.hasOwn(languages, language)) throw new Error(`${context} contains an unsupported language code.`);
    const wording = checkText(content, `${context} (${language})`, limit);
    if (language !== "en" && language !== additionalLanguage && wording.trim()) {
      throw new Error(`${context} includes ${languages[language]} (${language}). Set that language as the template's additional language or remove the unused translation.`);
    }
    return [language, wording];
  }));
}

function uuid(value, context) {
  if (typeof value !== "string" || !uuidPattern.test(value)) throw new Error(`${context} must be a UUID.`);
  return value.toLowerCase();
}

function uniqueId(value, context, usedIds) {
  const id = value === undefined ? crypto.randomUUID() : uuid(value, context);
  if (usedIds.has(id)) throw new Error(`${context} is duplicated.`);
  usedIds.add(id);
  return id;
}

function normalizeQuestion(value, index, questionIds, language) {
  const context = `Question ${index + 1}`;
  const { type, required = true, points = 1 } = record(value, context, questionFields);
  if (!questionTypes.has(type)) throw new Error(`${context} type must be radio, checkbox, short, or long.`);
  if (typeof required !== "boolean") throw new Error(`${context} required must be true or false.`);
  if (typeof points !== "number" || points < 0 || points > 1000 || Math.round(points * 100) / 100 !== points) {
    throw new Error(`${context} points must be between 0 and 1000, with up to two decimal places.`);
  }
  const id = uniqueId(value.id, `${context} ID`, questionIds);
  const prompt = translations(value.prompt, `${context} prompt`, 2000, language);
  const rows = boundedArray(value.options, `${context} options`, 30);
  const keys = boundedArray(value.correct, `${context} correct answers`, 30);
  const choice = choiceTypes.has(type);
  if (!choice && rows.length) throw new Error(`${context} is a text question and cannot have answer options.`);
  if (type === "radio" && keys.length > 1) throw new Error(`${context} can have only one correct answer.`);

  const optionIds = new Set();
  const options = rows.map((option, optionIndex) => {
    const optionContext = `${context}, option ${optionIndex + 1}`;
    record(option, optionContext, optionFields);
    return {
      id: uniqueId(option.id, `${optionContext} ID`, optionIds),
      label: translations(option.label, `${optionContext} label`, 500, language)
    };
  });
  const usedKeys = new Set();
  const correct = keys.map((answer, answerIndex) => {
    const answerContext = `${context}, correct answer ${answerIndex + 1}`;
    if (!choice) return checkText(answer, answerContext, 5000);
    const answerId = uuid(answer, answerContext);
    if (!optionIds.has(answerId)) throw new Error(`${answerContext} must reference an option ID from this question.`);
    if (usedKeys.has(answerId)) throw new Error(`${answerContext} repeats an option ID.`);
    usedKeys.add(answerId);
    return answerId;
  });
  return { id, type, prompt, required, points, options, correct };
}

// PostgreSQL's JSONB text representation includes a space after each separator.
function storageJson(value) {
  if (Array.isArray(value)) return `[${value.map(storageJson).join(", ")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value).map(([key, item]) => `${JSON.stringify(key)}: ${storageJson(item)}`);
    return `{${entries.join(", ")}}`;
  }
  return JSON.stringify(value);
}

function normalizeQuiz(value) {
  record(value, "The quiz");
  const { language = "none" } = value;
  if (language !== "none" && (typeof language !== "string" || language === "en" || !Object.hasOwn(languages, language))) {
    throw new Error("The test's additional language is unsupported.");
  }
  const title = translations(value.title, "The title", 160, language);
  if (!title.en?.trim()) throw new Error("Enter an English title for the test.");
  const description = translations(value.description, "The description", 4000, language);
  const questionIds = new Set();
  const questions = boundedArray(value.questions, "The question list", 100)
    .map((question, index) => normalizeQuestion(question, index, questionIds, language));
  const quiz = { title, description, language, duration_minutes: QUIZ_DURATION_MINUTES, status: "draft", questions };
  if (utf8.encode(storageJson(quiz)).byteLength > maxStoredQuizBytes) {
    throw new Error("The quiz content is over the 3 MB storage limit.");
  }
  return quiz;
}

export function exportQuizTemplate(quiz) {
  const { title, description, language, duration_minutes, questions } = normalizeQuiz(quiz);
  const template = { schemaVersion, title, description, language, duration_minutes, questions };
  const text = `${JSON.stringify(template, null, 2)}\n`;
  if (utf8.encode(text).byteLength > MAX_QUIZ_TEMPLATE_BYTES) {
    throw new Error("The formatted quiz template is over the 4 MB file limit.");
  }
  return text;
}

// Missing question and option IDs are generated. Missing optional values use draft defaults.
// The quiz's ID, status and duration in the file cannot change those of the new draft.
export function importQuizTemplate(text) {
  if (typeof text !== "string") throw new Error("Choose a JSON quiz template file.");
  if (text.length > MAX_QUIZ_TEMPLATE_BYTES || utf8.encode(text).byteLength > MAX_QUIZ_TEMPLATE_BYTES) {
    throw new Error("Choose a quiz template smaller than 4 MB.");
  }

  let template;
  try {
    template = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    throw new Error("The file is not valid JSON.");
  }
  record(template, "The quiz template");
  if (template.schemaVersion !== schemaVersion) throw new Error("Use a quiz template with schemaVersion 1.");
  record(template, "The quiz template", templateFields);
  return normalizeQuiz(template);
}
