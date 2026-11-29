// V1's GPT family checks, which pick a category's model-specific prompt append: the last path segment of a model id,
// lowercased, contains the family's version.

function modelName(model: string): string {
  return (model.includes("/") ? (model.split("/").pop() ?? model) : model).toLowerCase()
}

export function isGpt5_5Model(model: string): boolean {
  const name = modelName(model)
  return name.includes("gpt-5.5") || name.includes("gpt-5-5")
}

export function isGpt5_6Model(model: string): boolean {
  const name = modelName(model)
  return name.includes("gpt-5.6") || name.includes("gpt-5-6")
}

export function isGpt6Model(model: string): boolean {
  return modelName(model).includes("gpt-6")
}
