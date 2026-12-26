import { languages } from "./languages.js";

const schemaVersion = 1;
const maxFileBytes = 4_000_000;
const maxBatchBytes = 20_000_000;
const maxQuizBytes = 3_000_000;
const maxFiles = Object.keys(languages).length - 1;
const utf8 = new TextEncoder();
const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const templateFields = new Set(["schemaVersion", "language", "title", "title_en", "description", "description_en", "questions"]);
const questionFields = new Set(["id", "prompt", "prompt_en", "options"]);
const optionFields = new Set(["id", "label", "label_en"]);

function validateLanguage(language) {
  if (typeof language !== "string" || language === "en" || !Object.hasOwn(languages, language)) {
    throw new Error("Choose a supported regional language code for the template.");
  }
}

function record(value, context, allowedFields) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${context} must be a JSON object.`);
  }
  if (allowedFields && Object.keys(value).some(field => !allowedFields.has(field))) {
    throw new Error(`${context} contains an unsupported field.`);
  }
  return value;
}

function optionalArray(value = [], context, limit) {
  if (!Array.isArray(value)) throw new Error(`${context} must be an array.`);
  if (value.length > limit) throw new Error(`${context} can have at most ${limit} entries.`);
  return value;
}

function optionalText(value = "", context, limit) {
  if (typeof value !== "string") throw new Error(`${context} must be text.`);
  if (/[\u0000\uD800-\uDFFF]/u.test(value)) throw new Error(`${context} contains invalid text characters.`);
  if ([...value].length > limit) throw new Error(`${context} can have at most ${limit} characters.`);
  return value;
}

function uuid(value, context) {
  if (typeof value !== "string" || !uuidPattern.test(value)) throw new Error(`${context} must be a UUID.`);
  return value.toLowerCase();
}

function textPair(field, value, language, limit) {
  return {
    [field]: optionalText(value?.[language], field, limit),
    [`${field}_en`]: optionalText(value?.en, `${field}_en`, limit)
  };
}

export function exportLocalizationTemplate(quiz, language) {
  validateLanguage(language);
  const template = {
    schemaVersion,
    language,
    ...textPair("title", quiz.title, language, 160),
    ...textPair("description", quiz.description, language, 4000),
    questions: quiz.questions.map(question => ({
      id: uuid(question.id, "Question ID"),
      ...textPair("prompt", question.prompt, language, 2000),
      options: question.options.map(option => ({
        id: uuid(option.id, "Option ID"),
        ...textPair("label", option.label, language, 500)
      }))
    }))
  };
  const json = `${JSON.stringify(template, null, 2)}\n`;
  if (utf8.encode(json).byteLength > maxFileBytes) throw new Error("The translation template is over the 4 MB file limit.");
  return json;
}

function matchingItem(idValue, context, items, seen) {
  const id = uuid(idValue, `${context} ID`);
  if (seen.has(id)) throw new Error(`${context} repeats an ID.`);
  const item = items.get(id);
  if (!item) throw new Error(`${context} ID does not match this test.`);
  seen.add(id);
  return item;
}

function applyText(target, change, field, language, context, limit) {
  optionalText(change[`${field}_en`], `${context} English reference`, limit);
  const translated = optionalText(change[field], context, limit);
  if (!translated.trim()) return 0;
  target[field] = { ...target[field], [language]: translated };
  return 1;
}

function applyTemplate(quiz, template, questionIndex) {
  const { language } = template;
  let total = applyText(quiz, template, "title", language, "The title", 160);
  total += applyText(quiz, template, "description", language, "The description", 4000);

  const seenQuestions = new Set();
  const questions = optionalArray(template.questions, "The question list", 100);
  for (const [index, entry] of questions.entries()) {
    const context = `Question entry ${index + 1}`;
    const change = record(entry, context, questionFields);
    const question = matchingItem(change.id, context, questionIndex, seenQuestions);
    total += applyText(question, change, "prompt", language, `${context} prompt`, 2000);

    const options = optionalArray(change.options, `${context} options`, 30);
    if (!options.length) continue;
    const optionIndex = new Map(question.options.map(option => [uuid(option.id, "Option ID"), option]));
    const seenOptions = new Set();
    for (const [optionPosition, optionEntry] of options.entries()) {
      const optionContext = `${context}, option entry ${optionPosition + 1}`;
      const optionChange = record(optionEntry, optionContext, optionFields);
      const option = matchingItem(optionChange.id, optionContext, optionIndex, seenOptions);
      total += applyText(option, optionChange, "label", language, `${optionContext} label`, 500);
    }
  }
  if (!total) throw new Error("Enter at least one translated title, description, question, or option.");
}

function parseTemplate(text) {
  let template;
  try {
    template = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    throw new Error("The file is not valid JSON.");
  }
  record(template, "The translation template", templateFields);
  if (template.schemaVersion !== schemaVersion) throw new Error("Use a translation template with schemaVersion 1.");
  validateLanguage(template.language);
  return template;
}

// Count JSONB's spaces after commas and colons as part of the database payload.
function storageJson(value) {
  if (Array.isArray(value)) return `[${value.map(storageJson).join(", ")}]`;
  if (value !== null && typeof value === "object") {
    const fields = Object.entries(value).filter(([, item]) => item !== undefined);
    return `{${fields.map(([key, item]) => `${JSON.stringify(key)}: ${storageJson(item)}`).join(", ")}}`;
  }
  return JSON.stringify(value);
}

function fileError(name, reason) {
  return new Error(`${name}: ${reason}`);
}

export async function mergeLocalizationFiles(quiz, files) {
  const selected = Array.from(files);
  if (!selected.length) throw new Error("Choose at least one translation template.");
  if (selected.length > maxFiles) {
    throw new Error(`Choose up to ${maxFiles} translation files, one per regional language. First extra file: ${selected[maxFiles].name}.`);
  }

  let declaredBytes = 0;
  for (const file of selected) {
    if (file.size > maxFileBytes) throw fileError(file.name, "The file is over the 4 MB limit.");
    declaredBytes += file.size;
    if (declaredBytes > maxBatchBytes) throw fileError(file.name, "Together, the files exceed the 20 MB batch limit.");
  }

  // Changes stay in this clone until the entire batch succeeds.
  const translatedQuiz = structuredClone(quiz);
  const questionIndex = new Map(translatedQuiz.questions.map(question => [uuid(question.id, "Question ID"), question]));
  const appliedLanguages = new Set();
  let actualBytes = 0;
  for (const file of selected) {
    try {
      const text = await file.text();
      if (text.length > maxFileBytes) throw new Error("The file is over the 4 MB limit.");
      const bytes = utf8.encode(text).byteLength;
      if (bytes > maxFileBytes) throw new Error("The file is over the 4 MB limit.");
      actualBytes += bytes;
      if (actualBytes > maxBatchBytes) throw new Error("Together, the files exceed the 20 MB batch limit.");
      const template = parseTemplate(text);
      if (appliedLanguages.has(template.language)) throw new Error("Choose only one translation file per language.");
      applyTemplate(translatedQuiz, template, questionIndex);
      appliedLanguages.add(template.language);
    } catch (error) {
      throw fileError(file.name, error instanceof Error ? error.message : "The file could not be read.");
    }
  }

  const applied = [...appliedLanguages];
  if (translatedQuiz.language === "none") translatedQuiz.language = applied[0];
  const { id, title, description, language, duration_minutes, status, questions } = translatedQuiz;
  const storedQuiz = { id, title, description, language, duration_minutes, status, questions };
  if (utf8.encode(storageJson(storedQuiz)).byteLength > maxQuizBytes) {
    throw fileError(selected.at(-1).name, "Together, these translations bring the test over the 3 MB database limit.");
  }
  return { quiz: translatedQuiz, languages: applied };
}
