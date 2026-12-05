// Shared display labels. The portal owns plans, balances, and charge tariffs.
(function (root) {
  "use strict";

  const MODELS = Object.freeze([
    Object.freeze({ id: "omni_flash", label: "Omni 1.1 Flash", defaultCost: 12 }),
    Object.freeze({ id: "veo_lite", label: "Veo 3.1 - Lite", defaultCost: 4 }),
    Object.freeze({ id: "veo_fast", label: "Veo 3.1 - Fast", defaultCost: 10 }),
    Object.freeze({ id: "veo_quality", label: "Veo 3.1 - Quality", defaultCost: 100 })
  ]);
  const DEFAULT_CONFIG = Object.freeze({
    modelCosts: Object.freeze(Object.fromEntries(MODELS.map(model => [model.id, model.defaultCost]))),
    downloadCosts: Object.freeze({ video4k: 50 })
  });

  function normalizeConfig(value) {
    const costs = value && typeof value === "object" && value.modelCosts && typeof value.modelCosts === "object"
      ? value.modelCosts : {};
    return { modelCosts: Object.fromEntries(MODELS.map(model => {
      const cost = costs[model.id];
      return [model.id, Number.isSafeInteger(cost) && cost >= 0 ? cost : model.defaultCost];
    })), downloadCosts: { video4k: Number.isSafeInteger(value?.downloadCosts?.video4k) && value.downloadCosts.video4k >= 0
      ? value.downloadCosts.video4k : 50 } };
  }

  function modelById(id) {
    return MODELS.find(model => model.id === id) || MODELS[0];
  }

  const api = { MODELS, DEFAULT_CONFIG, normalizeConfig, modelById };
  root.FlowCreditsCore = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(globalThis);
