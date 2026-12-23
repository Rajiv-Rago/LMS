export class InvalidStorageKeyError extends Error {
  constructor(message = "Invalid storage key") {
    super(message);
    this.name = "InvalidStorageKeyError";
  }
}

export class StorageConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StorageConfigurationError";
  }
}
