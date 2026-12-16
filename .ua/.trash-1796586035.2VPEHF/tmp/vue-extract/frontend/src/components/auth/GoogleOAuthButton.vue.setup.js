
import { useAuthProviders } from '../../composables/useAuthProviders'

defineProps({
  label: {
    type: String,
    default: 'Masuk dengan Google'
  }
})

const { googleEnabled } = useAuthProviders()
