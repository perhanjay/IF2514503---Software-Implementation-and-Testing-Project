
import { ArrowLeft, ArrowRight } from 'lucide-vue-next'

defineProps({
  badge: {
    type: String,
    required: true
  },
  title: {
    type: String,
    required: true
  },
  subtitle: {
    type: String,
    required: true
  },
  updatedAt: {
    type: String,
    required: true
  },
  crossLinkTo: {
    type: String,
    required: true
  },
  crossLinkLabel: {
    type: String,
    required: true
  },
  sections: {
    type: Array,
    required: true
  }
})
