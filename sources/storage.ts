import { AuthRESTDataSource } from '@elody/base-graphql';

export class StorageAPI extends AuthRESTDataSource {
  public baseURL = `${this.environment.api.storageApiUrl}`;
}
