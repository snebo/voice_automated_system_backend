/**
 * Made-up businesses with scripted phone menus. The numbers are from the
 * 555-01XX range, which is reserved for fiction.
 */
export interface Contact {
  name: string;
  title: string;
  department: string;
  email: string;
  extension: string;
}

export interface Desk {
  greeting: string;
  reply: string;
  contact: Contact;
}

export type MenuNode =
  | { prompt: string; options: Record<string, MenuNode> }
  | { desk: Desk };

export interface DemoBusiness {
  id: string;
  name: string;
  type: string;
  city: string;
  phone: string;
  goals: string[];
  menu: MenuNode;
}

const desk = (
  opening: string,
  name: string,
  title: string,
  department: string,
  email: string,
  extension: string,
): { desk: Desk } => ({
  desk: {
    greeting: `${opening}, ${department}, this is ${name.split(' ')[0]} speaking. How can I help you?`,
    reply: `Sure. I'm ${name}, the ${title.toLowerCase()}. My email is ${email} and my extension is ${extension}.`,
    contact: { name, title, department, email, extension },
  },
});

export const BUSINESSES: DemoBusiness[] = [
  {
    id: 'lakeside-clinic',
    name: 'Lakeside Family Clinic',
    type: 'Clinic',
    city: 'Austin, TX',
    phone: '+1 512 555 0142',
    goals: ['billing', 'appointments', 'pharmacy'],
    menu: {
      prompt:
        'Thank you for calling Lakeside Family Clinic. For appointments press 1. For billing press 2. For pharmacy press 3.',
      options: {
        '1': desk('Good morning', 'Maya Okafor', 'Scheduling Coordinator', 'appointments', 'maya.okafor@lakeside.example', '214'),
        '2': desk('Good morning', 'Daniel Reyes', 'Billing Manager', 'billing', 'daniel.reyes@lakeside.example', '231'),
        '3': desk('Hello', 'Priya Nair', 'Lead Pharmacist', 'pharmacy', 'priya.nair@lakeside.example', '248'),
      },
    },
  },
  {
    id: 'northwind-hospital',
    name: 'Northwind General Hospital',
    type: 'Hospital',
    city: 'Denver, CO',
    phone: '+1 303 555 0187',
    goals: ['administration', 'medical records', 'billing'],
    menu: {
      prompt:
        'You have reached Northwind General Hospital. For administration press 1. For medical records press 2. For billing press 3.',
      options: {
        '1': desk('Good afternoon', 'Grace Lindqvist', 'Office Administrator', 'administration', 'grace.lindqvist@northwind.example', '402'),
        '2': desk('Good afternoon', 'Tomas Herrera', 'Records Supervisor', 'medical records', 'tomas.herrera@northwind.example', '517'),
        '3': desk('Hello', 'Amara Bello', 'Accounts Lead', 'billing', 'amara.bello@northwind.example', '630'),
      },
    },
  },
  {
    id: 'brightpath-software',
    name: 'Brightpath Software',
    type: 'Software company',
    city: 'Seattle, WA',
    phone: '+1 206 555 0119',
    goals: ['support', 'sales'],
    menu: {
      prompt:
        'Welcome to Brightpath Software. Please select from the following. For sales press 1. For support press 2.',
      options: {
        '1': desk('Hi', 'Jonas Weber', 'Account Executive', 'sales', 'jonas.weber@brightpath.example', '12'),
        '2': {
          prompt:
            'You chose support. For billing press 1. For technical support press 2.',
          options: {
            '1': desk('Hello', 'Lena Park', 'Billing Specialist', 'billing', 'lena.park@brightpath.example', '31'),
            '2': desk('Hi', 'Sam Adeyemi', 'Support Engineer', 'technical support', 'sam.adeyemi@brightpath.example', '44'),
          },
        },
      },
    },
  },
];
