import { defineEventHandler } from 'h3'
import { handleProtectedResourceMetadata } from '../../../auth/protected-resource-metadata'

export default defineEventHandler((event) => handleProtectedResourceMetadata(event))
