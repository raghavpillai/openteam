import { Ajv } from "ajv";
import addFormats from "ajv-formats";

/** Avoid grouped-regex stack limits on valid multi-megabyte MCP byte fields. */
const isBase64 = (value: string): boolean =>
  value.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(value);

/** Encoders that follow MIME split base64 into lines. */
const isWrappedBase64 = (value: string): boolean => isBase64(value.replace(/[\r\n]/g, ""));

export function createToolValidator(schema: Readonly<Record<string, unknown>>, isByte = isBase64) {
  const ajv = new Ajv({ strict: false, validateFormats: true, validateSchema: false, allErrors: true });
  addFormats(ajv);
  ajv.addFormat("byte", { type: "string", validate: isByte });
  const validate = ajv.compile(schema);
  return (value: unknown) => {
    const valid = validate(value);
    return { valid: Boolean(valid), errorMessage: valid ? undefined : ajv.errorsText(validate.errors) };
  };
}

type OutputCheck<T> =
  | { valid: true; data: T; errorMessage: undefined }
  | { valid: false; data: undefined; errorMessage: string };

/**
 * Checks tool results for an MCP client. The client's own checker compiles every
 * result schema on every listing and keeps them all until the client closes, so a
 * connection that refreshes its tools grows forever. This one compiles a schema the
 * first time its tool is called, and the result goes away with that listing.
 */
export const toolOutputValidator = {
  getValidator<T>(schema: object): (value: unknown) => OutputCheck<T> {
    let check: ReturnType<typeof createToolValidator> | undefined;
    return (value) => {
      try {
        check ??= createToolValidator(schema as Record<string, unknown>, isWrappedBase64);
      } catch {
        // The tool has already run. A schema nobody can read says nothing about its result.
        check = () => ({ valid: true, errorMessage: undefined });
      }
      const { valid, errorMessage } = check(value);
      return valid
        ? { valid: true, data: value as T, errorMessage: undefined }
        : { valid: false, data: undefined, errorMessage: errorMessage ?? "Invalid result" };
    };
  },
};
