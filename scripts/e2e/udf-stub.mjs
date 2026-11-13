// What the local end-to-end rig puts in place of @microsoft/fabric-user-data-functions (see udf-hooks.mjs): the functions the app registers are kept by name,
// and the error the app throws for a message that is meant for the person (the runtime answers it with HTTP 422 and the code `UserThrown`).
export const registry = (globalThis.__smcE2eFunctions ??= new Map());

export class UserDataFunctions {
  func(name, handler) {
    registry.set(name, handler);
  }
}

export class UserThrownError extends Error {
  constructor(message = 'User Exception Thrown') {
    super(message);
    this.name = 'UserThrownError';
    this.errorCode = 'UserThrown';
  }
}
