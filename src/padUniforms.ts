/**
 * Optional compatibility pass for browsers with the original WGSL uniform
 * address-space constraints. Only the uniform structs emitted by naga and their
 * member types change, never the shader's local arrays or IO. Both stages use
 * the same pass and wgslStructs reads the resulting layout for CPU writes.
 */
export function padUniforms(wgsl: string): string {
  const structs = new Map(Array.from(wgsl.matchAll(/struct\s+(\w+)\s*\{([^}]*)\}/g), (m) => [m[1]!, m[2]!]));
  const used = new Set<string>();
  const visit = (name: string) => {
    const body = structs.get(name);
    if (!body || used.has(name)) return;
    used.add(name);
    for (const m of body.matchAll(/:\s*(?:array<\s*)?(\w+)/g)) visit(m[1]!);
  };
  for (const m of wgsl.matchAll(/var<uniform>\s+\w+\s*:\s*(\w+)/g)) visit(m[1]!);
  const wrappers = new Map<string, string>();
  const fields = new Set<string>();
  let result = wgsl.replace(/struct\s+(\w+)\s*\{([^}]*)\}/g, (whole, name: string, body: string) => {
    if (!used.has(name)) return whole;
    // 16-byte alignment rounds a struct's size (including array stride) up to 16.
    const aligned = body.replace(/^(\s*)(\w+\s*:)/, '$1@align(16) $2');
    const fieldsPadded = aligned.replace(/(\w+)\s*:\s*array<(f32|u32|i32|vec2<[fiu]32>),/g, (_, field: string, type: string) => {
      const wrapper = 'UniformStride_' + type.replace(/[<>]/g, '');
      wrappers.set(wrapper, type);
      fields.add(field);
      return field + ': array<' + wrapper + ',';
    });
    return 'struct ' + name + ' {' + fieldsPadded + '}';
  });
  if (!wrappers.size) return result;
  const defs = Array.from(wrappers, ([name, type]) => 'struct ' + name + ' { @align(16) xlate_value: ' + type + ', }').join('\n');
  result = result.replace(/\bstruct\s/, defs + '\nstruct ');
  // naga evaluates the index before a uniform access, so the bracket contains
  // an index value or a constant rather than another indexing expression.
  return result.replace(/\.(\w+)\[[^\]]+\]/g, (s, name: string) => fields.has(name) ? s + '.xlate_value' : s);
}
