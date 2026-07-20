export const demoPayload = {
  connection: { gitlabUrl: "https://gitlab.example.com", project: "payments/checkout", iid: 482 },
  rules: [
    {
      name: "review-conventions.mdc", path: ".cursor/rules/review-conventions.mdc",
      description: "Проведение review по конвенциям команды", globs: [], alwaysApply: false,
      reviewRule: true, matchedPaths: [], truncated: false,
      content: "Проверяй корректность бизнес-потока и предлагай исправление только для однозначного дефекта."
    },
    {
      name: "services.mdc", path: ".cursor/rules/services.mdc",
      description: "Правила для сервисов", globs: ["src/services/**"], alwaysApply: false,
      reviewRule: false, matchedPaths: ["src/services/payment-service.ts"], truncated: false,
      content: "Сервис должен сохранять бизнес-логику явной и не скрывать ошибки интеграции."
    }
  ],
  mr: {
    id: 482, iid: 482, title: "Добавить повтор оплаты после временной ошибки",
    description: "Повторяем списание один раз для временных ошибок провайдера и сохраняем причину финального отказа.",
    webUrl: "#", author: "Анна Смирнова", sourceBranch: "feature/payment-retry", targetBranch: "main",
    state: "opened", draft: false, changesCount: 5, sourceProjectId: 1, targetProjectId: 1,
    diffRefs: { base_sha: "base-demo", start_sha: "start-demo", head_sha: "head-demo" }
  },
  changes: [
    { old_path: "src/http/routes/payment.ts", new_path: "src/http/routes/payment.ts", diff: "@@ -18,5 +18,8 @@ router.post('/pay', async (req, res) => {\n-  const result = await paymentService.charge(req.body)\n+  const result = await paymentService.chargeWithRetry(req.body)\n+  if (result.status === 'failed') {\n+    metrics.increment('payment.final_failure')\n+  }\n   res.json(result)\n })" },
    { old_path: "src/services/payment-service.ts", new_path: "src/services/payment-service.ts", diff: "@@ -31,6 +31,18 @@ export class PaymentService {\n+  async chargeWithRetry(command: ChargeCommand) {\n+    const first = await this.provider.charge(command)\n+    if (!isTemporary(first.error)) return first\n+\n+    await delay(this.retryDelayMs)\n+    const second = await this.provider.charge(command)\n+    return { ...second, retried: true }\n+  }\n+\n   async charge(command: ChargeCommand) {\n     return this.provider.charge(command)\n   }" },
    { old_path: "src/integrations/acquiring-client.ts", new_path: "src/integrations/acquiring-client.ts", diff: "@@ -42,6 +42,7 @@ export async function charge(request: ChargeRequest) {\n   return {\n     status: response.status,\n+    error: mapProviderError(response.error_code),\n     transactionId: response.id\n   }\n }" },
    { old_path: "src/types/payment.ts", new_path: "src/types/payment.ts", diff: "@@ -7,4 +7,6 @@ export interface ChargeResult {\n   status: PaymentStatus\n   transactionId?: string\n+  error?: PaymentError\n+  retried?: boolean\n }" },
    { old_path: "config/payments.yml", new_path: "config/payments.yml", diff: "@@ -3,3 +3,4 @@ acquiring:\n   timeout_ms: 3000\n+  retry_delay_ms: 250\n   endpoint: ${ACQUIRING_URL}" }
  ]
};
