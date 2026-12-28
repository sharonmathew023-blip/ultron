// Shared by the browser and Worker. Never route a file's contents as an image prompt.
(function (root) {
  "use strict";
  const software = /\b(?:debug|debugging|debugger|bug|bugs|exception|traceback|stack trace|compile|compiler|syntax|error|errors|crash|code|program|function|javascript|typescript|python|html|css|json|react|sql|api|repo|git|terminal|console|app|application|game|site|website|web page|webpage|script|build|npm|server|ui|ux|component|layout|responsive|frontend|backend|spreadsheet|document|pdf)\b|[.](?:[cm]?[jt]sx?|py|html|css)\b|[\x60]{3}/i;
  const visual = /\b(?:image|picture|artwork|illustration|wallpaper|poster|drawing|photo|portrait|landscape|logo|icon|thumbnail|banner|graphic|social media post)\b/i;
  const create = /\b(?:create|generate|draw|paint|render|make|produce|design)\b/i;
  const directVisual = /\b(?:create|generate|draw|paint|render|design|edit|retouch|restore|make)\s+(?:(?:me|a|an|the|this|my|new|realistic|another)\s+){0,4}(?:image|illustration|picture|poster|photo|logo|icon|wallpaper|banner|portrait)\b(?!\s+(?:upload|editor|component|gallery|button|app|slider|picker|generator|viewer|grid|carousel|page|tool|resizer)\b)/i;

  function imageIntent(raw, hasImages) {
    if (typeof raw !== "string" || /(?:^|\n)(?:FILE: |BROWSER PAGE CONTEXT )/.test(raw)) return false;
    const text = raw.replace(/\s+/g, " ").trim();
    if (/^(?:what|why|how|when|where|who|which|explain|describe|review|analyse|analyze|tell me|can you explain)\b/i.test(text)) return false;
    if (/\b(?:image|photo|picture|logo|icon) (?:upload|editor|gallery|viewer|picker|carousel|slider|resizer|component|grid|app|generator|button)\b/i.test(text)) return false;
    if (software.test(text) && !directVisual.test(text)) return false;
    if (create.test(text) && visual.test(text)) return true;
    return hasImages && /\b(?:edit|change|modify|adjust|retouch|enhance|restore|remove|replace|swap|add|erase|recolor|recolour|colorize|colourize|stylize|restyle|transform|turn|make|convert|fix|clean up|improve|cinematic|cartoon|anime|sketch|painting|blur|crop|sharpen)\b/i.test(text);
  }

  root.ULTRONAttachmentRules = Object.freeze({ imageIntent });
})(globalThis);
