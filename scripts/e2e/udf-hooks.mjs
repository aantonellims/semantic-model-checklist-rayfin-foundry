// Module hooks for the local end-to-end rig (scripts/e2e/rig.mjs): the app's function_app.js registers its functions with the Fabric User Data Functions
// runtime, which needs a Functions host. Here that package is replaced by udf-stub.mjs, which only records the functions so that the rig can call them.
const STUB = new URL('./udf-stub.mjs', import.meta.url).href;

export async function resolve(specifier, context, nextResolve) {
  if (specifier === '@microsoft/fabric-user-data-functions') return { url: STUB, shortCircuit: true };
  return nextResolve(specifier, context);
}
