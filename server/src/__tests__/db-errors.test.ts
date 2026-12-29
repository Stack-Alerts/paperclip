import { describe, expect, it } from "vitest";
import { describeDatabaseViolation, isUniqueViolation } from "../db-errors.js";

const CONSTRAINT = "issues_open_routine_execution_uq";

describe("isUniqueViolation", () => {
  it("matches a bare postgres.js unique violation", () => {
    expect(isUniqueViolation({ code: "23505", constraint_name: CONSTRAINT }, CONSTRAINT)).toBe(true);
  });

  it("matches the node-postgres constraint field", () => {
    expect(isUniqueViolation({ code: "23505", constraint: CONSTRAINT }, CONSTRAINT)).toBe(true);
  });

  it("matches the error Drizzle wraps around the driver failure", () => {
    const wrapped = new Error("Failed query: update \"issues\" set \"execution_run_id\" = $1");
    (wrapped as { cause?: unknown }).cause = { code: "23505", constraint_name: CONSTRAINT };
    expect(isUniqueViolation(wrapped, CONSTRAINT)).toBe(true);
  });

  it("falls back to the driver message when the constraint name is not surfaced", () => {
    expect(isUniqueViolation({
      cause: {
        code: "23505",
        message: `duplicate key value violates unique constraint "${CONSTRAINT}"`,
      },
    }, CONSTRAINT)).toBe(true);
  });

  it("matches any unique violation when no constraint is named", () => {
    expect(isUniqueViolation({ cause: { code: "23505" } })).toBe(true);
  });

  it("ignores a unique violation on a different constraint", () => {
    expect(isUniqueViolation({ cause: { code: "23505", constraint_name: "issues_identifier_idx" } }, CONSTRAINT))
      .toBe(false);
  });

  it("ignores errors that are not unique violations", () => {
    expect(isUniqueViolation({ cause: { code: "23503", constraint_name: CONSTRAINT } }, CONSTRAINT)).toBe(false);
    expect(isUniqueViolation(new Error("boom"), CONSTRAINT)).toBe(false);
    expect(isUniqueViolation(null, CONSTRAINT)).toBe(false);
    expect(isUniqueViolation(undefined, CONSTRAINT)).toBe(false);
  });

  it("stops walking a self-referential cause chain", () => {
    const looped: { cause?: unknown } = {};
    looped.cause = looped;
    expect(isUniqueViolation(looped, CONSTRAINT)).toBe(false);
  });
});

describe("describeDatabaseViolation", () => {
  it("extracts the SQLSTATE and constraint name from a driver error wrapped by drizzle", () => {
    const wrapped = {
      message: "Failed query: insert into \"issues\"",
      cause: {
        code: "23505",
        constraint_name: "issues_identifier_idx",
        message: 'duplicate key value violates unique constraint "issues_identifier_idx"',
      },
    };
    expect(describeDatabaseViolation(wrapped)).toEqual({
      sqlState: "23505",
      constraintName: "issues_identifier_idx",
      message: 'duplicate key value violates unique constraint "issues_identifier_idx"',
    });
  });

  it("accepts the postgres.js constraint field and falls back to null when absent", () => {
    expect(describeDatabaseViolation({ code: "23505", constraint: CONSTRAINT }))
      .toMatchObject({ sqlState: "23505", constraintName: CONSTRAINT });
    expect(describeDatabaseViolation({ cause: { code: "23505", message: "duplicate key" } }))
      .toMatchObject({ sqlState: "23505", constraintName: null, message: "duplicate key" });
  });

  it("truncates long driver messages", () => {
    const summary = describeDatabaseViolation({ code: "40001", message: "x".repeat(1000) });
    expect(summary?.sqlState).toBe("40001");
    expect(summary!.message.length).toBeLessThanOrEqual(401);
  });

  it("returns null when the cause chain carries no SQLSTATE", () => {
    expect(describeDatabaseViolation(new Error("boom"))).toBeNull();
    expect(describeDatabaseViolation({ cause: new Error("still not a db error") })).toBeNull();
    expect(describeDatabaseViolation(null)).toBeNull();
    expect(describeDatabaseViolation(undefined)).toBeNull();
  });

  it("does not mistake non-SQLSTATE codes for database violations", () => {
    expect(describeDatabaseViolation({ code: "ERR_MODULE_NOT_FOUND" })).toBeNull();
    expect(describeDatabaseViolation({ code: "ECONNREFUSED", message: "connect refused" })).toBeNull();
  });
});
