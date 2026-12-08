// RFC8785 (JCS) canonicalization for bridge/protocol (P10).
// Keys sorted by UTF-16 code unit order (JavaScript default string order, which
// is exactly what RFC8785 requires). Numbers serialized by JSON.stringify
// (native ECMAScript semantics). Invalid JSON values never silently coerce.
export function validateJsonValue(value) {
  const active = new Set();
  const pending = [[value, false]];
  function checkString(text) {
    for (let i = 0; i < text.length; i += 1) {
      const unit = text.charCodeAt(i);
      if (unit >= 0xd800 && unit <= 0xdbff) {
        const next = text.charCodeAt(++i);
        if (!(next >= 0xdc00 && next <= 0xdfff)) {
          throw new TypeError("unpaired Unicode surrogate");
        }
      } else if (unit >= 0xdc00 && unit <= 0xdfff) {
        throw new TypeError("unpaired Unicode surrogate");
      }
    }
  }
  while (pending.length) {
    const [item, leaving] = pending.pop();
    if (leaving) { active.delete(item); continue; }
    if (item === null || typeof item === "boolean") continue;
    if (typeof item === "string") { checkString(item); continue; }
    if (typeof item === "number") {
      if (!Number.isFinite(item)) throw new TypeError("non-finite JSON number");
      if (Number.isInteger(item) && !Number.isSafeInteger(item)) {
        throw new TypeError("integer JSON values outside the safe range must be strings");
      }
      continue;
    }
    if (typeof item !== "object") throw new TypeError("value is not a JSON value");
    if (active.has(item)) throw new TypeError("circular JSON value");
    const prototype = Object.getPrototypeOf(item);
    if (Array.isArray(item) ? prototype !== Array.prototype :
        (prototype !== Object.prototype && prototype !== null)) {
      throw new TypeError("JSON object must be a plain object");
    }
    if (Object.getOwnPropertySymbols(item).length) throw new TypeError("symbol JSON object key");
    active.add(item);
    pending.push([item, true]);
    if (Array.isArray(item)) {
      if (Object.getOwnPropertyNames(item).length !== item.length + 1) {
        throw new TypeError("non-JSON array property");
      }
      for (let i = 0; i < item.length; i += 1) {
        if (!Object.hasOwn(item, i)) throw new TypeError("sparse JSON array");
        const descriptor = Object.getOwnPropertyDescriptor(item, String(i));
        if (!Object.hasOwn(descriptor, "value")) throw new TypeError("JSON array accessor");
        pending.push([descriptor.value, false]);
      }
    } else {
      for (const key of Object.keys(item)) {
        checkString(key);
        const descriptor = Object.getOwnPropertyDescriptor(item, key);
        if (!Object.hasOwn(descriptor, "value")) throw new TypeError("JSON object accessor");
        pending.push([descriptor.value, false]);
      }
    }
  }
}

export function canonicalize(value) {
  validateJsonValue(value);
  return serialize(value);
}

function serialize(value) {
  if (value === null || typeof value !== "object") {
    const s = JSON.stringify(value);
    if (s === undefined) {
      throw new TypeError("cannot canonicalize undefined");
    }
    return s;
  }
  if (Array.isArray(value)) {
    let output = "[";
    for (let i = 0; i < value.length; i += 1) {
      if (i) output += ",";
      output += serialize(value[i]);
    }
    return output + "]";
  }
  const keys = Object.keys(value).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + serialize(value[k])).join(",") + "}";
}
