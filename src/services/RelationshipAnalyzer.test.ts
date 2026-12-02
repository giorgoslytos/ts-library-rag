import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { API as TypeScriptAPI } from "typescript/async";
import { analyzeRelationships } from "./RelationshipAnalyzer.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((directory) =>
      fs.rm(directory, { recursive: true, force: true }),
    ),
  );
});

describe("TypeScript relationship analyzer", () => {
  it("uses the type checker to resolve calls, imports, exports, inheritance, and types", async () => {
    const directory = await fs.mkdtemp(
      path.join(os.tmpdir(), "rag-relationships-"),
    );
    tempDirs.push(directory);

    const paymentFile = path.join(directory, "payment.ts");
    const consumerFile = path.join(directory, "consumer.ts");
    await fs.writeFile(
      paymentFile,
      [
        "export interface Chargeable { charge(): void; }",
        "export function chargeCard(): void {}",
        "export class Payment implements Chargeable {",
        "  charge(): void { chargeCard(); }",
        "}",
        "export class PremiumPayment extends Payment {}",
      ].join("\n"),
    );
    await fs.writeFile(
      consumerFile,
      [
        'import { Payment, chargeCard } from "./payment.js";',
        "export const processPayment = (payment: Payment): void => {",
        "  chargeCard();",
        "  new Payment();",
        "  payment.charge();",
        "};",
      ].join("\n"),
    );

    const api = new TypeScriptAPI();
    try {
      const relationships = await analyzeRelationships(api, [
        paymentFile,
        consumerFile,
      ]);

      expect(relationships).toContainEqual(
        expect.objectContaining({
          sourceSymbol: "processPayment",
          targetSymbol: "chargeCard",
          relation: "calls",
        }),
      );
      expect(relationships).toContainEqual(
        expect.objectContaining({
          sourceQualifiedName: "Payment.charge",
          targetSymbol: "chargeCard",
          relation: "calls",
        }),
      );
      expect(relationships).toContainEqual(
        expect.objectContaining({
          sourceSymbol: "Payment",
          targetSymbol: "Chargeable",
          relation: "implements",
        }),
      );
      expect(relationships).toContainEqual(
        expect.objectContaining({
          sourceSymbol: "PremiumPayment",
          targetSymbol: "Payment",
          relation: "extends",
        }),
      );
      expect(relationships).toContainEqual(
        expect.objectContaining({
          sourceSymbol: "processPayment",
          targetSymbol: "Payment",
          relation: "calls",
        }),
      );
      expect(relationships).toContainEqual(
        expect.objectContaining({
          sourceSymbol: "processPayment",
          targetSymbol: "Payment",
          relation: "type_reference",
        }),
      );
      expect(relationships).toContainEqual(
        expect.objectContaining({
          sourceSymbol: "consumer",
          targetSymbol: "Payment",
          relation: "imports",
        }),
      );
      expect(relationships).toContainEqual(
        expect.objectContaining({
          sourceSymbol: "payment",
          targetSymbol: "Payment",
          relation: "exports",
        }),
      );
    } finally {
      await api.close();
    }
  });
});
